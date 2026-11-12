"""Archive EXP11 failure and EXP12 results; resume only this verified partial copy.

No recursive deletion/move or overwrite of an existing unrelated archive.
--dry-run performs the same read-only preflight. --self-check uses memory only.
"""
import argparse
import csv
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import time
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import quote, unquote
from urllib.request import urlopen

EXP = Path(__file__).resolve().parent
OLD = EXP.parent / 'EXP-20261111-11'
REPO = EXP.parents[3]
DESKTOP = Path(r'C:\Users\aica_\Desktop\파이어레인검증')
ARCHIVE = DESKTOP / '2026-11-11_입력해상도_비율_비교'
IDENTITY_NAME = '보관_식별.json'


def sha(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def load(path):
    return json.loads(Path(path).read_text(encoding='utf8'))


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + '\n').encode('utf8')


def atomic_write(path, data):
    """Only this named file is replaced; failed temporary files remain evidence."""
    path = Path(path)
    temporary = path.with_name(path.name + '.packaging.tmp')
    with temporary.open('wb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    for attempt in range(10):
        try:
            os.replace(temporary, path)
            return
        except PermissionError:
            if attempt == 9:
                raise
            time.sleep(0.1)


def preserve_file(path, data):
    """Idempotent generated evidence: reject unexpected existing bytes."""
    if path.exists():
        assert path.read_bytes() == data, f'Existing evidence differs; preserved without overwrite: {path}'
    else:
        atomic_write(path, data)


def inventory(root, excludes=()):
    return [{'path': p.relative_to(root).as_posix(), 'bytes': p.stat().st_size, 'sha256': sha(p)}
            for p in sorted(root.rglob('*')) if p.is_file() and p.relative_to(root).as_posix() not in excludes]


def validate_result(result):
    rows = result['results']
    assert result['status'] in ('EVALUATED', 'FAILED'), 'Runner must have reached a terminal state'
    assert result['planned_runs'] == len(rows) == 180
    assert [r['run_index'] for r in rows] == list(range(1, 181))
    assert all(r['status'] in ('EVALUATED', 'FAILED', 'NOT_RUN') for r in rows)
    assert all(type(r['inference_started']) is bool for r in rows)
    counts = {'planned': 180, 'attempted': sum(r['inference_started'] for r in rows),
              'successful': sum(r['status'] == 'EVALUATED' for r in rows),
              'failed': sum(r['status'] == 'FAILED' for r in rows),
              'not_run': sum(r['status'] == 'NOT_RUN' for r in rows)}
    for short, key in (('attempted', 'attempted_runs'), ('successful', 'successful_runs'),
                       ('failed', 'failed_runs'), ('not_run', 'not_run_runs')):
        assert result[key] == counts[short], f'Runner count mismatch: {key}'
    assert counts['successful'] + counts['failed'] + counts['not_run'] == 180
    assert all(r['inference_started'] for r in rows if r['status'] == 'EVALUATED')
    gate = result['baseline_gate']
    if result['status'] == 'EVALUATED':
        assert result['exit_code'] == 0 and counts['successful'] == counts['attempted'] == 180
        assert result['integrity_unchanged'] is True and result['runtime_unchanged'] is True
        assert result['fingerprints_before'] == result['fingerprints_after']
        assert result['runtime_before'] == result['runtime_after']
        assert gate['status'] == 'PASSED' and gate['checked'] == gate['planned'] == 30
        assert all(r['variant_id'] == 'square-512' and r['different_label_pixels_vs_baseline'] == 0 for r in rows[:30])
    else:
        assert result['exit_code'] != 0
    return counts


def replace_index_row(raw, row, experiment_id):
    prefix = (experiment_id + ',').encode('utf8')
    lines = raw.splitlines(keepends=True)
    assert sum(line.startswith(prefix) for line in lines) == 1
    stream = io.StringIO(newline='')
    csv.DictWriter(stream, fieldnames=list(row), lineterminator='\n').writerow(row)
    updated = b''.join(stream.getvalue().encode('utf8') if line.startswith(prefix) else line for line in lines)
    unchanged_before = b''.join(line for line in lines if not line.startswith(prefix))
    unchanged_after = b''.join(line for line in updated.splitlines(keepends=True) if not line.startswith(prefix))
    assert unchanged_before == unchanged_after
    return updated, unchanged_before


def check_links(text, parent, boundary, future=()):
    assert '\ufffd' not in text, 'Invalid Korean text replacement character'
    count = 0
    for target in re.findall(r'\]\(([^)]+)\)', text):
        if target.startswith('#') or re.match(r'^https?://', target):
            continue
        assert not re.match(r'^[A-Za-z][A-Za-z0-9+.-]*:', target), 'Local evidence links must be relative'
        assert not target.startswith(('/', '\\')), 'Local evidence links must be relative'
        resolved = (parent / unquote(target.split('#')[0])).resolve()
        assert resolved.is_relative_to(boundary.resolve()), f'Link escapes evidence folder: {target}'
        assert resolved.exists() or resolved in future, f'Missing local evidence link: {target}'
        count += 1
    return count


def previous_archives(records):
    previous = []
    for old in sorted(DESKTOP.iterdir()):
        manifest_path = old / '증거파일목록.json'
        if old == ARCHIVE or not old.is_dir() or not manifest_path.is_file():
            continue
        manifest = load(manifest_path)
        for item in manifest['files']:
            path = (old / item['path']).resolve()
            assert path.is_relative_to(old.resolve())
            assert path.stat().st_size == item['bytes'] and sha(path) == item['sha256']
        excluded = manifest.get('excluded', ['증거파일목록.json'])
        assert inventory(old, excluded) == manifest['files']
        for row in load(old / '실험색인.json'):
            assert next(r for r in records if r['실험ID'] == row['실험ID']) == row
        previous.append({'folder': old.name, 'files_unchanged': len(inventory(old))})
    assert len(previous) == 7
    return previous


def preflight():
    result_path = EXP / 'attempt-01/results.json'
    result = load(result_path)
    counts = validate_result(result)
    old_result = load(OLD / 'attempt-01/results.json')
    old_counts = validate_result(old_result)
    assert old_result['status'] == 'FAILED' and old_counts == {'planned': 180, 'attempted': 29, 'successful': 29, 'failed': 1, 'not_run': 150}
    summary_path = EXP / 'evaluation-attempt-01/comparison-summary.json'
    summary, review = load(summary_path), load(EXP / 'independent-review.json')
    assert summary['status'] in ('EVALUATED', 'FAILED', 'PARTIAL', 'INCOMPLETE')
    assert review['status'] == 'PASS' and review['exit_code'] == 0
    expected_artifacts = {'runner_results': result_path, 'comparison_summary': summary_path, 'catalog': EXP / 'catalog.json',
                          'runner_script': EXP / 'runner.py', 'evaluate_script': EXP / 'evaluate.py'}
    for key, expected_path in expected_artifacts.items():
        reviewed = review['reviewed_artifacts'][key]
        assert Path(reviewed['path']).resolve() == expected_path.resolve()
        assert reviewed['sha256'] == sha(expected_path), f'Independent review is stale: {key}'
    catalog = load(EXP / 'catalog.json')
    assert catalog['retry_provenance']['previous_results_sha256'] == sha(OLD / 'attempt-01/results.json')
    before = load(EXP / 'product-before.json')
    assert all(sha(REPO / name) == value for name, value in before['source_sha256'].items())
    if result['status'] == 'EVALUATED':
        assert all(sha(Path(path)) == value for path, value in result['fingerprints_after'].items())
    index = REPO / 'data/field/experiments/index.csv'
    raw = index.read_bytes()
    records = list(csv.DictReader(io.StringIO(raw.decode('utf8'))))
    assert len({r['실험ID'] for r in records}) == len(records)
    assert all(len(r) == 15 for r in csv.reader(io.StringIO(raw.decode('utf8'))) if r)
    row = dict(next(r for r in records if r['실험ID'] == EXP.name))
    old_row = dict(next(r for r in records if r['실험ID'] == OLD.name))
    assert old_row['판정'].startswith('실패:')
    observed = (f"180개 계획 중 실제 추론 {counts['attempted']}, 성공 {counts['successful']}, 실패 {counts['failed']}, 미실행 {counts['not_run']}. "
                '입력 영역별 6설정·동일 하단810/540·같은 픽셀 수 비교와 개별 악화를 report.md에 기록. '
                '이전 EXP11의 성공29·실패1·미실행150은 별도 보존하며 새 분모에 포함하지 않음.')
    judgment = ('통과: 실행 기록·기준 일치·무결성·독립 검산 확인 (품질/KPI 합격과 구분)'
                if result['status'] == summary['status'] == 'EVALUATED'
                else '실패: 실행 또는 평가의 최종 상태 미통과; 유효 결과·실패·미실행과 사유를 보존')
    assert (not row['관찰값'] and not row['판정']) or (row['관찰값'] == observed and row['판정'] == judgment)
    row['관찰값'], row['판정'] = observed, judgment
    updated, preserved = replace_index_row(raw, row, EXP.name)
    assert hashlib.sha256(preserved).hexdigest() == (EXP / 'index-before.sha256').read_text().strip()
    note = (EXP / 'inputs.md').read_text(encoding='utf8')
    if '- 관찰값: \n' in note and '- 판정: \n' in note:
        note = note.replace('- 관찰값: \n', '- 관찰값: ' + observed + '\n').replace('- 판정: \n', '- 판정: ' + judgment + '\n')
    else:
        assert '- 관찰값: ' + observed + '\n' in note and '- 판정: ' + judgment + '\n' in note
    report = (EXP / 'report.md').read_text(encoding='utf8')
    check_links(report, EXP, EXP.parent)
    check_links((OLD / 'report.md').read_text(encoding='utf8'), OLD, OLD)
    parent_readme = DESKTOP / 'README.md'
    readme_raw = parent_readme.read_bytes()
    check_links(readme_raw.decode('utf8'), DESKTOP, DESKTOP)
    previous = previous_archives(records)
    check = subprocess.run(['git', 'diff', '--check'], cwd=REPO, capture_output=True)
    assert check.returncode == 0, check.stderr.decode('utf8', errors='replace')
    with urlopen('http://127.0.0.1:8050/scene3d/integrated/', timeout=10) as response:
        assert response.status == 200
    identity = {'schema': 'firelane.exp12-archive-identity.v1', 'experiment_ids': [OLD.name, EXP.name],
                'runner_results_sha256': sha(result_path), 'summary_sha256': sha(summary_path),
                'catalog_sha256': sha(EXP / 'catalog.json'), 'review_sha256': sha(EXP / 'independent-review.json'),
                'previous_results_sha256': sha(OLD / 'attempt-01/results.json')}
    if ARCHIVE.exists() and any(ARCHIVE.iterdir()):
        identity_path = ARCHIVE / IDENTITY_NAME
        if not identity_path.exists():
            # A failed first atomic replacement may leave only our identity temp file.
            temporary_identity = identity_path.with_name(identity_path.name + '.packaging.tmp')
            assert set(ARCHIVE.iterdir()) == {temporary_identity}, 'Unidentified existing archive is preserved'
            identity_path = temporary_identity
        saved_identity = load(identity_path)
        assert {k: v for k, v in saved_identity.items() if k != 'created_at'} == identity, 'Existing archive belongs to different evidence'
        identity = saved_identity
    else:
        identity['created_at'] = datetime.now(UTC).isoformat()
    return {'result': result, 'summary_status': summary['status'], 'counts': counts, 'old_counts': old_counts, 'before': before, 'records': records,
            'row': row, 'old_row': old_row, 'index': index, 'raw': raw, 'updated': updated, 'preserved': preserved,
            'note': note, 'report': report, 'readme_raw': readme_raw, 'previous': previous, 'identity': identity,
            'diff_log': b'git diff --check\nexit_code=0\n' + check.stdout + check.stderr}


def copy_evidence(source, destination):
    expected = inventory(source)
    destination.mkdir(parents=True, exist_ok=True)
    for item in expected:
        target = destination / item['path']
        assert target.resolve().is_relative_to(destination.resolve())
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists():
            assert target.stat().st_size == item['bytes'] and sha(target) == item['sha256'], f'Existing copied evidence differs: {target}'
            continue
        temporary = target.with_name(target.name + '.packaging.tmp')
        shutil.copyfile(source / item['path'], temporary)
        assert sha(temporary) == item['sha256']
        os.replace(temporary, target)
    assert inventory(source) == expected == inventory(destination)
    return expected


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dry-run', action='store_true', help='Validate completed evidence without writing files')
    parser.add_argument('--self-check', action='store_true', help='Run memory-only regression checks')
    args = parser.parse_args(argv)
    if args.self_check:
        self_check()
        return
    prepared = preflight()
    if args.dry_run:
        print(json.dumps({'status': 'PREFLIGHT_PASSED', 'runner_status': prepared['result']['status'], **prepared['counts']}, ensure_ascii=False))
        return
    ARCHIVE.mkdir(exist_ok=True)
    preserve_file(ARCHIVE / IDENTITY_NAME, encoded(prepared['identity']))
    # The note may already be finalized after a partial attempt. CSV is still unchanged.
    atomic_write(EXP / 'inputs.md', prepared['note'].encode('utf8'))
    preserve_file(EXP / 'final-diff-check.log', prepared['diff_log'])
    preserve_file(EXP / 'product-unchanged.json', encoded({**prepared['before'], 'checked_at': prepared['identity']['created_at'],
        'source_hashes_unchanged': True, 'server_http_status': 200, 'server_left_running': True}))
    preserve_file(EXP / 'evidence-manifest.json', encoded({'experiment_id': EXP.name, 'excluded': ['evidence-manifest.json'],
        'files': inventory(EXP, ['evidence-manifest.json', 'evidence-manifest.json.packaging.tmp'])}))
    copied = {}
    for source in (OLD, EXP):
        copied[source.name] = copy_evidence(source, ARCHIVE / '실험자료' / source.name)

    def prefix(match):
        target = match.group(1)
        if target.startswith('#') or re.match(r'^https?://', target):
            return match.group(0)
        return '](실험자료/' + EXP.name + '/' + target + ')'

    report = re.sub(r'\]\(([^)]+)\)', prefix, prepared['report'])
    report += ('\n\n[이전 중단 실험의 실패 기록](실험자료/' + OLD.name + '/report.md) · '
               '[별도 증거 목록](01_증거목록.md) · [전체 파일 SHA-256](증거파일목록.json) · [보관 확인](보관_검증결과.json)\n')
    preserve_file(ARCHIVE / '00_검증결과_설명.md', report.encode('utf8'))
    preserve_file(ARCHIVE / '실험색인.json', encoded([prepared['old_row'], prepared['row']]))
    lines = ['# 입력 해상도와 비율 비교 — 별도 증거 목록', '',
             'EXP11의 중단 기록 전체와 EXP12의 새 180개 계획을 별도 폴더에 보존합니다. 이전 성공 29개는 새 비교 분모에 합치지 않습니다.', '',
             '- [결과 설명과 비교 사진](00_검증결과_설명.md)', '- [전체 파일 SHA-256](증거파일목록.json)',
             '- [보관 검증](보관_검증결과.json)', '', '| 번호 | 파일 | 크기(byte) |', '|---|---|---:|']
    for number, (experiment_name, item) in enumerate(((experiment, item) for experiment in (OLD.name, EXP.name) for item in copied[experiment]), 1):
        path = '실험자료/' + experiment_name + '/' + item['path']
        lines.append(f"| E{number:04} | [{path}]({quote(path, safe='/')}) | {item['bytes']:,} |")
    preserve_file(ARCHIVE / '01_증거목록.md', ('\n'.join(lines) + '\n').encode('utf8'))
    future = {(ARCHIVE / name).resolve() for name in ('증거파일목록.json', '보관_검증결과.json')}
    for name in ('00_검증결과_설명.md', '01_증거목록.md'):
        check_links((ARCHIVE / name).read_text(encoding='utf8'), ARCHIVE, ARCHIVE, future)
    assert all(inventory(source) == inventory(ARCHIVE / '실험자료' / source.name) == copied[source.name] for source in (OLD, EXP))
    assert all(sha(REPO / name) == value for name, value in prepared['before']['source_sha256'].items())
    if prepared['result']['status'] == 'EVALUATED':
        assert all(sha(Path(path)) == value for path, value in prepared['result']['fingerprints_after'].items())
    # Commit the new experiment row only after evidence copies and local links pass.
    assert prepared['index'].read_bytes() == prepared['raw'], 'Index changed during packaging; no overwrite'
    atomic_write(prepared['index'], prepared['updated'])
    assert prepared['index'].read_bytes() == prepared['updated']
    _, preserved_now = replace_index_row(prepared['updated'], prepared['row'], EXP.name)
    assert preserved_now == prepared['preserved']
    parent_readme = DESKTOP / 'README.md'
    assert parent_readme.read_bytes() == prepared['readme_raw'], 'Desktop README changed during packaging; no overwrite'
    entry = ('\n## 여러 입력 해상도와 비율 비교\n\n- [180개 결과·사진·설명](' + ARCHIVE.name + '/00_검증결과_설명.md)\n'
             '- [별도 증거 목록](' + ARCHIVE.name + '/01_증거목록.md)\n\nEXP11 중단 자료와 EXP12 재실행을 별도 보존합니다. 3D 튜닝 자료이며 실제 CCTV 성능과 구분합니다.\n').encode('utf8')
    if ARCHIVE.name.encode('utf8') in prepared['readme_raw']:
        assert entry in prepared['readme_raw'], 'Existing Desktop entry differs; preserved without overwrite'
    else:
        atomic_write(parent_readme, prepared['readme_raw'] + entry)
    verification = {'checked_at': prepared['identity']['created_at'], 'copies_sha256_match': True,
        'experiment_files': {key: len(value) for key, value in copied.items()},
        'previous_archives_unchanged': prepared['previous'], 'previous_index_rows_bytes_unchanged': True,
        'csv_records': len(prepared['records']), 'all_rows_15_columns': True,
        'runner_status': prepared['result']['status'], 'summary_status': prepared['summary_status'], 'new_experiment': prepared['counts'],
        'previous_failed_experiment': prepared['old_counts'], 'separate_denominators': True,
        'source_code_unchanged': True, 'independent_review_artifact_hashes_match': True, 'remote_writes': False}
    preserve_file(ARCHIVE / '보관_검증결과.json', encoded(verification))
    manifest = {'schema': 'firelane.validation-archive.v1', 'date': '2026-11-11',
                'excluded': ['증거파일목록.json'], 'hash_algorithm': 'SHA-256',
                'files': inventory(ARCHIVE, ['증거파일목록.json', '증거파일목록.json.packaging.tmp'])}
    preserve_file(ARCHIVE / '증거파일목록.json', encoded(manifest))
    assert inventory(ARCHIVE, ['증거파일목록.json']) == manifest['files']
    links = sum(check_links(path.read_text(encoding='utf8'), path.parent, DESKTOP)
                for path in (ARCHIVE / '00_검증결과_설명.md', ARCHIVE / '01_증거목록.md', parent_readme))
    assert previous_archives(list(csv.DictReader(io.StringIO(prepared['index'].read_text(encoding='utf8'))))) == prepared['previous']
    assert all(inventory(source) == copied[source.name] for source in (OLD, EXP))
    assert all(sha(REPO / name) == value for name, value in prepared['before']['source_sha256'].items())
    print(json.dumps({'status': 'VERIFIED', 'runner_status': prepared['result']['status'], 'archive': str(ARCHIVE),
                      'files': len(manifest['files']) + 1, 'valid_links': links, 'previous_archives': 7}, ensure_ascii=False))


def self_check():
    import copy
    rows = [{'run_index': i, 'status': 'EVALUATED', 'inference_started': True,
             'variant_id': 'square-512' if i <= 30 else 'native-512', 'different_label_pixels_vs_baseline': 0} for i in range(1, 181)]
    fixture = {'status': 'EVALUATED', 'exit_code': 0, 'planned_runs': 180, 'attempted_runs': 180, 'successful_runs': 180,
               'failed_runs': 0, 'not_run_runs': 0, 'results': rows, 'integrity_unchanged': True, 'runtime_unchanged': True,
               'fingerprints_before': {'a': 'sha'}, 'fingerprints_after': {'a': 'sha'}, 'runtime_before': {'v': 1}, 'runtime_after': {'v': 1},
               'baseline_gate': {'status': 'PASSED', 'checked': 30, 'planned': 30}}
    assert validate_result(fixture)['successful'] == 180
    for key, value in (('status', 'RUNNING'), ('attempted_runs', 179), ('integrity_unchanged', False), ('runtime_unchanged', False)):
        bad = copy.deepcopy(fixture); bad[key] = value
        try:
            validate_result(bad)
        except AssertionError:
            pass
        else:
            raise AssertionError('Invalid terminal result was accepted: ' + key)
    failed = copy.deepcopy(fixture)
    failed.update(status='FAILED', exit_code=1, integrity_unchanged=False)
    assert validate_result(failed)['successful'] == 180, 'Terminal failure remains a failure despite 180 successful rows'
    raw = '실험ID,관찰값,판정\r\nEXP-OLD,"이전, 값",실패\r\nEXP-NEW,,\n'.encode()
    row = {'실험ID': 'EXP-NEW', '관찰값': '새 값, 쉼표', '판정': '통과'}
    updated, preserved = replace_index_row(raw, row, 'EXP-NEW')
    assert preserved == '실험ID,관찰값,판정\r\nEXP-OLD,"이전, 값",실패\r\n'.encode()
    assert replace_index_row(updated, row, 'EXP-NEW')[0] == updated
    assert list(csv.DictReader(io.StringIO(updated.decode('utf8'))))[-1] == row
    print(json.dumps({'status': 'SELF_CHECK_PASSED', 'checks': 9, 'filesystem_writes': 0, 'archive_created': False}))


if __name__ == '__main__':
    main()
