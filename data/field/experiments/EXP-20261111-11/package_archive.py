"""Archive the completed, reviewed experiment in the user-requested Desktop folder."""
import csv
import hashlib
import io
import json
import re
import shutil
import subprocess
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import unquote
from urllib.request import urlopen

EXP = Path(__file__).resolve().parent
REPO = EXP.parents[3]
DESKTOP = Path(r'C:\Users\aica_\Desktop\파이어레인검증')
ARCHIVE = DESKTOP / '2026-11-11_입력해상도_비율_비교'


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def dump(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + '\n', encoding='utf8', newline='\n')


def inventory(root, excludes=()):
    return [{'path': p.relative_to(root).as_posix(), 'bytes': p.stat().st_size, 'sha256': sha(p)}
            for p in sorted(root.rglob('*')) if p.is_file() and p.relative_to(root).as_posix() not in excludes]


def main():
    assert not ARCHIVE.exists(), 'Never overwrite an existing archive'
    summary = json.loads((EXP / 'evaluation-attempt-01/comparison-summary.json').read_text(encoding='utf8'))
    review = json.loads((EXP / 'independent-review.json').read_text(encoding='utf8'))
    assert summary['status'] == 'EVALUATED' and review['status'] == 'PASS'
    assert (EXP / 'report.md').is_file()
    result = json.loads((EXP / 'attempt-01/results.json').read_text(encoding='utf8'))
    rows = result['results']
    assert len(rows) == 180
    success = sum(r['status'] == 'EVALUATED' for r in rows)
    failures = sum(r['status'] == 'FAILED' for r in rows)
    notrun = len(rows) - success - failures
    before = json.loads((EXP / 'product-before.json').read_text(encoding='utf8'))
    assert all(sha(REPO / name) == value for name, value in before['source_sha256'].items())
    index = REPO / 'data/field/experiments/index.csv'
    raw = index.read_bytes()
    old_lines = [line for line in raw.splitlines(keepends=True) if not line.startswith((EXP.name + ',').encode())]
    assert hashlib.sha256(b''.join(old_lines)).hexdigest() == (EXP / 'index-before.sha256').read_text().strip()
    records = list(csv.DictReader(io.StringIO(raw.decode('utf8'))))
    row = next(x for x in records if x['실험ID'] == EXP.name)
    assert not row['관찰값'] and not row['판정']
    observed = f'180개 계획 중 성공 {success}, 실패 {failures}, 미실행 {notrun}. 입력 영역별 6설정·동일 하단810/540·같은 픽셀 수 비교와 개별 악화를 report.md에 기록. 실제 전처리 사진과 예측·GT·로그 보관.'
    judgment = '통과: 실행 기록·기준 일치·독립 검산 확인 (품질/KPI 합격과 구분)' if success == 180 else '실패: 실패/미실행 포함; 세부 원인과 유효 결과 보존'
    row['관찰값'], row['판정'] = observed, judgment
    buf = io.StringIO(newline='')
    csv.DictWriter(buf, fieldnames=list(row), lineterminator='\n').writerow(row)
    updated = b''.join(buf.getvalue().encode('utf8') if line.startswith((EXP.name + ',').encode()) else line
                       for line in raw.splitlines(keepends=True))
    index.write_bytes(updated)
    note = EXP / 'inputs.md'
    text = note.read_text(encoding='utf8')
    assert '- 관찰값: \n' in text and '- 판정: \n' in text
    note.write_text(text.replace('- 관찰값: \n', '- 관찰값: ' + observed + '\n')
                   .replace('- 판정: \n', '- 판정: ' + judgment + '\n'), encoding='utf8', newline='\n')
    check = subprocess.run(['git', 'diff', '--check'], cwd=REPO, capture_output=True)
    assert check.returncode == 0, check.stderr.decode('utf8', errors='replace')
    (EXP / 'final-diff-check.log').write_text('git diff --check\nexit_code=0\n' + check.stdout.decode('utf8') + check.stderr.decode('utf8'), encoding='utf8')
    with urlopen('http://127.0.0.1:8050/scene3d/integrated/', timeout=10) as response:
        http_status = response.status
    dump(EXP / 'product-unchanged.json', {**before, 'checked_at': datetime.now(UTC).isoformat(),
                                        'source_hashes_unchanged': True, 'server_http_status': http_status,
                                        'server_left_running': True})
    dump(EXP / 'evidence-manifest.json', {'experiment_id': EXP.name, 'excluded': ['evidence-manifest.json'],
                                         'files': inventory(EXP, ['evidence-manifest.json'])})
    ARCHIVE.mkdir()
    saved = ARCHIVE / '실험자료' / EXP.name
    shutil.copytree(EXP, saved)
    assert inventory(EXP) == inventory(saved)

    def prefix(match):
        target = match.group(1)
        if re.match(r'^[A-Za-z][A-Za-z0-9+.-]*:', target) or target.startswith('#'):
            return match.group(0)
        return '](실험자료/' + EXP.name + '/' + target + ')'

    report = re.sub(r'\]\(([^)]+)\)', prefix, (EXP / 'report.md').read_text(encoding='utf8'))
    report += '\n\n[별도 증거 목록](01_증거목록.md) · [전체 파일 SHA-256](증거파일목록.json) · [보관 확인](보관_검증결과.json)\n'
    (ARCHIVE / '00_검증결과_설명.md').write_text(report, encoding='utf8', newline='\n')
    dump(ARCHIVE / '실험색인.json', [row])
    lines = ['# 입력 해상도와 비율 비교 — 별도 증거 목록', '',
             'EXP-20261111-11의 원본 사진·정답·실제 전처리 사진·180개 실행 기록과 설명을 보존합니다.', '',
             '- [결과 설명과 비교 사진](00_검증결과_설명.md)',
             '- [전체 파일 SHA-256](증거파일목록.json)', '- [보관 검증](보관_검증결과.json)', '',
             '| 번호 | 파일 | 크기(byte) |', '|---|---|---:|']
    lines += [f"| E{i:04} | [{f['path']}]({f['path']}) | {f['bytes']:,} |" for i, f in enumerate(inventory(ARCHIVE), 1)]
    (ARCHIVE / '01_증거목록.md').write_text('\n'.join(lines) + '\n', encoding='utf8', newline='\n')
    parent_readme = DESKTOP / 'README.md'
    text = parent_readme.read_text(encoding='utf8')
    assert ARCHIVE.name not in text
    text += '\n## 여러 입력 해상도와 비율 비교\n\n- [180개 결과·사진·설명](' + ARCHIVE.name + '/00_검증결과_설명.md)\n- [별도 증거 목록](' + ARCHIVE.name + '/01_증거목록.md)\n\n3D 튜닝 자료의 비교이며, 실제 CCTV 성능과 구분합니다.\n'
    parent_readme.write_text(text, encoding='utf8', newline='\n')
    previous = []
    for old in sorted(DESKTOP.iterdir()):
        manifest_path = old / '증거파일목록.json'
        if old == ARCHIVE or not old.is_dir() or not manifest_path.is_file():
            continue
        manifest = json.loads(manifest_path.read_text(encoding='utf8'))
        for f in manifest['files']:
            path = old / f['path']
            assert path.stat().st_size == f['bytes'] and sha(path) == f['sha256']
        assert len(inventory(old)) == len(manifest['files']) + 1
        for r in json.loads((old / '실험색인.json').read_text(encoding='utf8')):
            assert next(x for x in records if x['실험ID'] == r['실험ID']) == r
        previous.append({'folder': old.name, 'files_unchanged': len(manifest['files']) + 1})
    assert len(previous) == 7
    assert all(len(r) == 15 for r in csv.reader(io.StringIO(index.read_text(encoding='utf8'))) if r)
    assert len({r['실험ID'] for r in records}) == len(records)
    dump(ARCHIVE / '증거파일목록.json', {})
    dump(ARCHIVE / '보관_검증결과.json', {})
    links = 0
    for path in [ARCHIVE / '00_검증결과_설명.md', ARCHIVE / '01_증거목록.md', parent_readme]:
        text = path.read_text(encoding='utf8')
        assert '\ufffd' not in text
        for target in re.findall(r'\]\(([^)]+)\)', text):
            if re.match(r'^[A-Za-z][A-Za-z0-9+.-]*:', target) or target.startswith('#'):
                continue
            assert (path.parent / unquote(target.split('#')[0])).resolve().exists(), (path, target)
            links += 1
    dump(ARCHIVE / '보관_검증결과.json', {'checked_at': datetime.now(UTC).isoformat(),
        'experiment_files': len(inventory(EXP)), 'copies_sha256_match': True,
        'previous_archives_unchanged': previous, 'previous_index_rows_unchanged': True,
        'csv_records': len(records), 'all_rows_15_columns': True, 'valid_local_links': links,
        'planned': 180, 'successful': success, 'failed': failures, 'not_run': notrun,
        'source_code_unchanged': True, 'remote_writes': False})
    manifest = {'schema': 'firelane.validation-archive.v1', 'date': '2026-11-11',
                'excluded': ['증거파일목록.json'], 'hash_algorithm': 'SHA-256',
                'files': inventory(ARCHIVE, ['증거파일목록.json'])}
    dump(ARCHIVE / '증거파일목록.json', manifest)
    assert inventory(ARCHIVE, ['증거파일목록.json']) == manifest['files']
    print(json.dumps({'status': 'VERIFIED', 'archive': str(ARCHIVE), 'files': len(manifest['files']) + 1,
                      'valid_links': links, 'previous_archives': len(previous)}, ensure_ascii=False))


if __name__ == '__main__':
    main()
