"""Run each requested missing combination through the unchanged local B2 CLI."""
import json
import subprocess
import sys
from pathlib import Path

exp = Path(__file__).resolve().parent
catalog = {c['id']: c for c in json.loads((exp / 'conditions.json').read_text(encoding='utf8'))}
commit = 'd3eb752e0b25dc33f40789a6091df8a85f7e1b1c'
for name in sys.argv[1:]:
    condition = catalog[name]
    assert Path(condition['captures_root']).is_relative_to(exp)
    commands = [('full', [sys.executable, '-B', str(exp / 'analyze-full.py'),
                          str(exp / name / 'full'), 'attempt-01'])]
    for height, script in [(810, 'crop-analyze.py'), (540, 'crop540-analyze.py')]:
        commands.append((str(height), [sys.executable, '-B', str(exp / script),
            '--captures-root', condition['captures_root'], '--condition', name,
            '--output', str(exp / name / f'crop{height}-attempt-01'),
            '--analysis-commit', commit, '--capture-commit', commit]))
    for mode, command in commands:
        with (exp / f'{name}-{mode}-inference.log').open('w', encoding='utf8') as log:
            result = subprocess.run(command, stdout=log, stderr=subprocess.STDOUT)
        event = f'event=CONDITION_MODE_COMPLETED condition={name} mode={mode} exit_code={result.returncode}'
        with (exp / 'inference-batch-events.log').open('a', encoding='utf8') as log:
            log.write(event + '\n')
        print(event, flush=True)
        if result.returncode:
            raise SystemExit(result.returncode)
