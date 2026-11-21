"""Authorized PR450 upgrade: dev 23de477e, DB e7c41a9d3b52 -> 62d54a7c83bf.

Adapted from the successful 2026-11-10 manual procedure. Adds the incident_frame table
(simulation rows restored from earlier capture rounds by the migration itself) and the
nullable analysis_job.incident_id/direction_id columns with a CHECK and a foreign key,
in real and simulation.
Requires before/after backup and isolated restore, original-row preservation,
privilege checks, live image/mount/service validation, then deploy-state update.
Preserves shared settings and DB/certificate volumes. Failure recovers the old
application; it never downgrades the additive schema. No remote execution here.
"""
import argparse
import fcntl
import hashlib
import importlib.util
import json
import os
import re
import signal
import stat
import sys
import traceback
from pathlib import Path

sys.dont_write_bytecode = True
EXPERIMENT = 'EXP-20261111-02'
OLD_COMMIT = 'd3eb752e0b25dc33f40789a6091df8a85f7e1b1c'
NEW_COMMIT = '23de477ecbb1bf6b8c048da3895c1b4049e3c801'
OLD_REVISION = 'e7c41a9d3b52'
NEW_REVISION = '62d54a7c83bf'
NEW_MIGRATION_FILES = ('migrations/versions/62d54a7c83bf_add_incident_frame.py',)
NEW_MIGRATION_SHA256 = '61955ed33c70c999b957500be1fa5ccd7c330f200fd42bbd2af716a1bafae459'
SCHEMAS = ('real', 'simulation')
JOB_COLUMNS = ('incident_id', 'direction_id')
JOB_CONSTRAINTS = ('ck_job_incident_direction', 'fk_job_incident')
# Everything the new table brings: the relation, its rows, columns, constraints and indexes.
NEW_TABLE_LABEL = re.compile(r'(?:(?:relation|rows):(?:real|simulation)\.incident_frame'
                             r'|(?:column|constraint):(?:real|simulation)\.incident_frame\.[A-Za-z0-9_]+'
                             r'|index:(?:real|simulation)\.(?:incident_frame_pkey|ix_incident_frame_direction))')
DB_HELPER = Path('/var/tmp/firelane-backup-check-EXP-20261103-03/db_backup.py')
DB_HELPER_SHA = '57a0f62376dacc90e25b2eda047bd5b44872ab44e3367ae1ded0fa94de4d0be9'
OUT = Path('/opt/firelane/backups/live-upgrade-pr450')
MODEL_DIR = Path('/opt/firelane/shared/model-b2')
WEIGHTS_SHA256 = '9da37afadcec53d31c5f5c5c8a4eedd6b9d04f89bd1a31c7794c56599a97a550'


def need(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def new_file(path, data, mode=0o600):
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    with os.fdopen(fd, 'wb') as handle:
        handle.write(data)
        handle.flush()
        os.fsync(handle.fileno())


def json_file(path, value):
    new_file(path, (json.dumps(value, ensure_ascii=True, sort_keys=True, indent=2) + '\n').encode())


def replace_file(path, data, metadata):
    temporary = path.with_name('.' + path.name + '.upgrade-pr450.tmp')
    new_file(temporary, data, stat.S_IMODE(metadata.st_mode))
    os.chown(temporary, metadata.st_uid, metadata.st_gid)
    temporary.chmod(stat.S_IMODE(metadata.st_mode))
    temporary.replace(path)
    fd = os.open(str(path.parent), os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def load_module(name, path, expected_sha):
    need(path.is_file() and not path.is_symlink(), 'helper_path_invalid')
    need(sha(path.read_bytes()) == expected_sha, 'helper_hash_mismatch')
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def safe_reason(exc):
    value = getattr(exc, 'reason', None) or str(exc)
    return value if re.fullmatch(r'[a-z0-9_]+', value) else type(exc).__name__


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--commit', required=True)
    parser.add_argument('--release', required=True, type=Path)
    parser.add_argument('--package-dir', required=True, type=Path)
    parser.add_argument('--deploy-helper', required=True, type=Path)
    parser.add_argument('--deploy-helper-sha256', required=True)
    args = parser.parse_args()
    need(os.geteuid() == 0, 'root_required')
    need(args.commit == NEW_COMMIT, 'unexpected_target_commit')
    need(args.commit != OLD_COMMIT, 'new_commit_required')
    os.umask(0o077)
    need(OUT.parent.resolve(strict=True) == Path('/opt/firelane/backups'), 'unexpected_output_parent')
    OUT.mkdir(mode=0o700, exist_ok=True)
    need(OUT.resolve() == OUT and OUT.stat().st_uid == 0 and
         stat.S_IMODE(OUT.stat().st_mode) == 0o700, 'unsafe_output_directory')
    need(not (OUT / 'baseline.json').exists(), 'previous_upgrade_evidence_present')
    config_path = Path('/etc/firelane/dev-deploy.json')
    config_bytes = config_path.read_bytes()
    config = json.loads(config_bytes)
    state_path = Path(config['state_file'])
    need(state_path == Path('/etc/firelane/dev-deploy-state.json'), 'unexpected_state_path')
    lock = state_path.with_suffix('.lock').open('a')
    fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    state_bytes = state_path.read_bytes()
    state_metadata = state_path.stat()
    state = json.loads(state_bytes)
    need(state['commit'] == OLD_COMMIT, 'baseline_commit_changed')
    release = args.release.resolve(strict=True)
    need(release == Path(config['release_root']).resolve(strict=True) / args.commit / 'code',
         'unexpected_new_release')
    old_release = Path(state['release']).resolve(strict=True)
    need(old_release == Path(config['release_root']).resolve(strict=True) / OLD_COMMIT / 'code',
         'unexpected_old_release')
    deploy = load_module('deploy_upgrade', args.deploy_helper, args.deploy_helper_sha256)
    sys.path[:0] = [str(DB_HELPER.parent), str(release / 'tools'), str(release / 'src')]
    db = load_module('db_backup_upgrade', DB_HELPER, DB_HELPER_SHA)
    docker = db.Docker()
    new_image = 'firelane-api-ai:' + args.commit
    secrets_dir = Path(config['secrets_dir']).resolve(strict=True)
    env_path = Path(config['env_file']).resolve(strict=True)
    need(('FIRELANE_AI_MODEL_DIR=' + str(MODEL_DIR) + '\n').encode() in env_path.read_bytes(), 'env_model_dir_unexpected')
    need(MODEL_DIR.is_dir() and not MODEL_DIR.is_symlink(), 'model_dir_missing')
    need(sha((MODEL_DIR / 'model.safetensors').read_bytes()) == WEIGHTS_SHA256, 'model_weights_mismatch')
    admin_names = ['firelane-live-upgrade-pr450-' + kind for kind in ('preflight', 'probe', 'admin')]
    stopped = switched = state_written = False
    migrated = False
    before_containers = before_settings = before_snapshot = None
    report = {'experiment_id': EXPERIMENT, 'outcome': 'failed', 'commit': args.commit,
              'previous_commit': OLD_COMMIT, 'old_revision': OLD_REVISION, 'new_revision': NEW_REVISION,
              'backup_helper_sha256': DB_HELPER_SHA, 'deploy_helper_sha256': args.deploy_helper_sha256,
              'database_downgrade_attempted': False}

    def run(command, label, **kwargs):
        output = deploy.run_command(command, **kwargs)
        new_file(OUT / (label + '.log'), output)
        return output

    def inspect_containers():
        result = {}
        for service in ('api', 'db', 'edge'):
            ids = deploy.run_command(['docker', 'ps', '-q', '--filter',
                 'label=com.docker.compose.project=' + config['project'], '--filter',
                 'label=com.docker.compose.service=' + service], timeout=10).decode().split()
            need(len(ids) == 1, 'existing_service_not_unique')
            value = docker.inspect(ids[0], 'inspect_service')
            result[service] = {'id': value['Id'], 'image': value['Config']['Image'],
                'mounts': sorted((m['Type'], m['Source'], m['Destination']) for m in value['Mounts'])}
        return result

    def settings():
        # Nothing in .env or .secrets may change during this upgrade.
        paths = [env_path, *sorted(p for p in secrets_dir.rglob('*') if p.is_file())]
        return {str(p): (stat.S_IMODE(p.stat().st_mode), p.stat().st_uid, p.stat().st_gid,
                         sha(p.read_bytes())) for p in paths}

    def compose(directory, image, label):
        command = ['docker', 'compose', '--project-name', config['project'],
                   '--env-file', config['env_file']]
        for name in deploy.COMPOSE_FILES:
            command += ['-f', str(directory / name)]
        command += ['--profile', 'api', 'up', '-d', '--no-deps', '--no-build',
                    '--force-recreate', 'api', 'edge']
        return run(command, label, cwd=directory,
                   env=dict(os.environ, FIRELANE_API_AI_IMAGE=image), timeout=120)

    def base_container(name, network, user='0:0'):
        return ['docker', 'run', '--rm', '--name', name, '--label',
            'firelane.recovery=' + EXPERIMENT, '--pull=never', '--network', network,
            '--read-only', '--user', user, '--cap-drop', 'ALL', '--security-opt',
            'no-new-privileges', '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
            '--workdir', '/work', '--mount',
            'type=bind,src=' + str(release / 'tools') + ',dst=/work/tools,readonly']

    def database_admin():
        command = base_container(admin_names[2], 'host')
        for name in ('migrations', 'alembic.ini'):
            command += ['--mount', 'type=bind,src=' + str(release / name) + ',dst=/work/' + name + ',readonly']
        for name in ('postgres_admin_password.txt', 'postgres_migration_password.txt',
                     'postgres_api_password.txt', 'postgres_readonly_password.txt'):
            command += ['--mount', 'type=bind,src=' + str(secrets_dir / name) +
                        ',dst=/work/.secrets/' + name + ',readonly']
        return command

    def sql(text, label):
        return docker.check(['exec', '-i', before_containers['db']['id'], 'psql',
            '--no-psqlrc', '--quiet', '--tuples-only', '--no-align',
            '--username=firelane_admin', '--dbname=firelane', '--set=ON_ERROR_STOP=1', '--file=-'],
            label, 'preservation_query_failed', 'See private upgrade records',
            input_bytes=text.encode(), diagnostics=OUT, timeout=120)

    def preserved_original_rows(snapshot, label):
        # Hash an explicit ROW of only pre-backup columns. PostgreSQL may flatten a
        # subquery's whole-row reference after a nullable column is appended.
        expected = [r for r in snapshot if r[0] == 'rows' and not r[1].startswith('firelane_meta.')]
        qi = lambda value: '"' + value.replace('"', '""') + '"'
        statements = ["SET TimeZone TO 'UTC'; SET DateStyle TO 'ISO, YMD'; SET IntervalStyle TO 'postgres'; SET extra_float_digits TO 3; SET bytea_output TO 'hex'; SET search_path TO pg_catalog;"]
        for row in expected:
            columns = [c[3] for c in sorted((c for c in snapshot if c[0] == 'column' and c[1] == row[1]), key=lambda c: c[2])]
            table = '.'.join(qi(part) for part in row[1].split('.'))
            statements.append("SELECT json_build_array('rows','" + row[1].replace("'", "''") +
                "',count(*),coalesce(md5(string_agg(h,'' ORDER BY h)),''))::text FROM "
                "(SELECT md5(ROW(" + ','.join('t.' + qi(c) for c in columns) +
                ")::text) h FROM " + table + " AS t) s;")
        actual = [json.loads(line) for line in sql('\n'.join(statements), label).decode().splitlines() if line.strip()]
        comparison = db.compare_snapshots(expected, actual)
        need(comparison['match'], 'original_rows_changed')
        return {'table_count': len(expected), 'row_total': sum(row[2] for row in expected), 'match': True}

    def fresh_verified_backup(label):
        directory = db.backup(config['project'], OUT, docker=docker)
        manifest = db.load_backup(directory)
        need(manifest.get('source_stable') is True, 'backup_source_unstable')
        result = db.restore_check(directory, docker=docker)
        json_file(OUT / (label + '-restore.json'), result)
        need(result.get('outcome') == 'verified' and result.get('mismatch_count') == 0
             and result.get('container_removed') is True and result.get('same_postgres_image') is True,
             'backup_restore_not_verified')
        return directory, manifest, result

    def cleanup_admin_containers():
        for name in admin_names:
            found = deploy.run_command(['docker', 'ps', '-aq', '--filter', 'name=^/' + name + '$'], timeout=10).strip()
            if found:
                info = docker.inspect(name, 'cleanup_upgrade_admin')
                need(info['Config']['Labels'].get('firelane.recovery') == EXPERIMENT,
                     'unexpected_admin_container')
                deploy.run_command(['docker', 'rm', '-f', name], timeout=60)
                need(not deploy.run_command(['docker', 'ps', '-aq', '--filter', 'name=^/' + name + '$'], timeout=10).strip(),
                     'admin_container_cleanup_failed')

    def jobs_active():
        return int(sql("SELECT (SELECT count(*) FROM real.analysis_job WHERE status IN ('queued','running')) + (SELECT count(*) FROM simulation.analysis_job WHERE status IN ('queued','running'));", 'active_jobs').strip())

    def new_objects_present():
        columns = int(sql("SELECT count(*) FROM information_schema.columns WHERE table_schema IN ('real','simulation') "
                          "AND table_name = 'analysis_job' AND column_name IN ('incident_id','direction_id');", 'new_columns').strip())
        tables = int(sql("SELECT count(*) FROM information_schema.tables WHERE table_schema IN ('real','simulation') "
                         "AND table_name = 'incident_frame';", 'new_tables').strip())
        return columns, tables

    def verify_added_column_values():
        valid = int(sql("SELECT count(*) FROM information_schema.columns WHERE table_schema IN ('real','simulation') "
                        "AND table_name='analysis_job' AND column_name IN ('incident_id','direction_id') "
                        "AND udt_name='text' AND is_nullable='YES' AND column_default IS NULL;", 'new_column_definition').strip())
        need(valid == len(SCHEMAS) * len(JOB_COLUMNS), 'new_column_definition_mismatch')
        populated = int(sql("SELECT (SELECT count(*) FROM real.analysis_job WHERE incident_id IS NOT NULL OR direction_id IS NOT NULL) + "
                            "(SELECT count(*) FROM simulation.analysis_job WHERE incident_id IS NOT NULL OR direction_id IS NOT NULL);", 'new_column_values').strip())
        need(populated == 0, 'preexisting_job_incident_not_null')
        # real has no capture rounds, so the migration restores frames into simulation only.
        frames = [int(v) for v in sql("SELECT (SELECT count(*) FROM real.incident_frame); "
                                      "SELECT (SELECT count(*) FROM simulation.incident_frame);", 'new_table_rows').split()]
        need(len(frames) == 2 and frames[0] == 0, 'unexpected_real_incident_frames')
        orphan = int(sql("SELECT count(*) FROM simulation.incident_frame f WHERE NOT EXISTS "
                         "(SELECT 1 FROM simulation.capture_request c, jsonb_array_elements(c.items) i "
                         "WHERE c.incident_id=f.incident_id AND i->>'photo_id'=f.photo_id);", 'new_table_sources').strip())
        need(orphan == 0, 'restored_frame_without_capture_round')
        return {'real': frames[0], 'simulation': frames[1]}

    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
    try:
        members = deploy.verified_members(args.package_dir, args.commit)
        need(all((release / name).is_file() and (release / name).read_bytes() == data
                 for name, data in members.items()), 'release_package_differs')
        need(all(name in members for name in NEW_MIGRATION_FILES), 'new_migration_missing_from_package')
        # Keep the automatic schema guard intact: this manual procedure accepts
        # exactly one reviewed migration and no edits to any existing migration.
        incoming_schema = {name: sha(data) for name, data in members.items()
                           if name == 'alembic.ini' or name.startswith('migrations/')}
        previous_schema = deploy.schema_fingerprint(old_release)
        need(set(incoming_schema) == set(previous_schema) | set(NEW_MIGRATION_FILES),
             'unexpected_schema_file_delta')
        need(all(incoming_schema[name] == digest for name, digest in previous_schema.items()),
             'existing_schema_file_changed')
        need(incoming_schema[NEW_MIGRATION_FILES[0]] == NEW_MIGRATION_SHA256,
             'new_migration_hash_mismatch')
        for name, key in (('.env', 'env_file'), ('.secrets', 'secrets_dir')):
            need((release / name).is_symlink() and (release / name).resolve(strict=True) ==
                 Path(config[key]).resolve(strict=True), 'release_settings_link_changed')
        deploy.run_command(['docker', 'image', 'inspect', new_image], timeout=10)
        before_containers, before_settings = inspect_containers(), settings()
        need(before_containers['api']['image'] == state['image'], 'baseline_image_mismatch')
        need(any(dest == '/model' and source == str(MODEL_DIR)
                 for _, source, dest in before_containers['api']['mounts']), 'baseline_model_mount_unexpected')
        for name in admin_names:
            need(not deploy.run_command(['docker', 'ps', '-aq', '--filter', 'name=^/' + name + '$'], timeout=10).strip(),
                 'prior_admin_container_present')
        baseline = {'state': state, 'config_sha256': sha(config_bytes), 'containers': before_containers,
                    'settings_fingerprints': before_settings}
        json_file(OUT / 'baseline.json', baseline)
        preflight = ("import sqlalchemy,psycopg,alembic;from pathlib import Path;"
                     "files=['migrations/env.py'," + ','.join("'" + f + "'" for f in NEW_MIGRATION_FILES) + "];"
                     "[compile(Path('/work',p).read_bytes(),p,'exec') for p in files]")
        preflight_container = base_container(admin_names[0], 'none') + ['--mount',
            'type=bind,src=' + str(release / 'migrations') + ',dst=/work/migrations,readonly']
        run(preflight_container + [new_image, 'python', '-B', '-c', preflight],
            'runtime-preflight', timeout=60)
        # The new image must accept the installed B2 folder before anything changes (11/5 lesson).
        probe = base_container(admin_names[1], 'none', user='10001:10001') + ['--mount',
            'type=bind,src=' + str(MODEL_DIR) + ',dst=/model,readonly', new_image, 'sh', '-c',
            'exec "$FIRE_LANE_SEGMENT_PYTHON" -B "$FIRELANE_MODEL_HEALTH_CHECK" --model-dir /model']
        readiness = json.loads(run(probe, 'model-readiness-probe', timeout=300).decode().strip().splitlines()[-1])
        need(readiness.get('ready') is True, 'new_image_model_not_ready')
        report['model_readiness_probe'] = readiness
        deploy.verify_service(config)
        need(jobs_active() == 0, 'analysis_jobs_active')
        need(new_objects_present() == (0, 0), 'new_objects_preexist')
        stopped = True
        run(['docker', 'stop', '--time', '30', before_containers['api']['id']], 'stop-api', timeout=60)
        need(jobs_active() == 0, 'analysis_jobs_became_active_before_stop')
        before_snapshot = docker.snapshot(before_containers['db']['id'], 'before_migration', OUT)
        need(db.summarize(before_snapshot)['alembic_version'] == [OLD_REVISION], 'unexpected_original_revision')
        backup_before, manifest, restore_before = fresh_verified_backup('before')
        need(db.compare_snapshots(before_snapshot, manifest['snapshot'])['match'], 'source_changed_after_api_stop')
        report['backup_before'] = str(backup_before)
        preserved_original_rows(before_snapshot, 'original_rows_before')
        run(database_admin() + [new_image, 'python', '-B', '-m', 'alembic', '-c',
            'alembic.ini', 'upgrade', NEW_REVISION], 'migration', timeout=300)
        migrated = True
        report['original_rows'] = preserved_original_rows(before_snapshot, 'original_rows_after')
        after = docker.snapshot(before_containers['db']['id'], 'after_migration', OUT)
        need(db.summarize(after)['alembic_version'] == [NEW_REVISION], 'migration_revision_mismatch')
        delta = db.compare_snapshots(before_snapshot, after)
        # Only revision metadata, row hashes of the two extended analysis_job tables and
        # the new incident_frame objects may change. Original-column row hashes above
        # must still match exactly.
        missing_allowed = {'alembic_version:' + OLD_REVISION, 'rows:firelane_meta.alembic_version'}
        missing_allowed |= {'rows:' + s + '.analysis_job' for s in SCHEMAS}
        unexpected_allowed = {'alembic_version:' + NEW_REVISION, 'rows:firelane_meta.alembic_version'}
        unexpected_allowed |= {'rows:' + s + '.analysis_job' for s in SCHEMAS}
        unexpected_allowed |= {'column:' + s + '.analysis_job.' + c for s in SCHEMAS for c in JOB_COLUMNS}
        unexpected_allowed |= {'constraint:' + s + '.analysis_job.' + c for s in SCHEMAS for c in JOB_CONSTRAINTS}
        unclassified_missing = [x for x in delta['missing'] if x not in missing_allowed]
        unclassified_unexpected = [x for x in delta['unexpected']
                                   if x not in unexpected_allowed and not NEW_TABLE_LABEL.fullmatch(x)]
        json_file(OUT / 'migration-differences.json', {'delta': delta,
            'missing_allowed': sorted(missing_allowed), 'unexpected_allowed': sorted(unexpected_allowed),
            'unclassified_missing': unclassified_missing, 'unclassified_unexpected': unclassified_unexpected})
        need(not unclassified_missing and not unclassified_unexpected, 'unexpected_migration_difference')
        need(new_objects_present() == (len(SCHEMAS) * len(JOB_COLUMNS), len(SCHEMAS)), 'new_objects_incomplete')
        report['restored_incident_frames'] = verify_added_column_values()
        privilege_output = run(database_admin() + [new_image, 'python', '-B',
            'tools/db_check_privileges.py'], 'privileges', timeout=300)
        summary = privilege_output.decode().strip().splitlines()[-1]
        need(re.fullmatch(r'SUMMARY passed=[1-9][0-9]* failed=0', summary), 'privilege_check_failed')
        report['privileges_summary'] = summary
        backup_after, post_manifest, restore_after = fresh_verified_backup('after')
        report['backup_after'] = str(backup_after)
        need(db.compare_snapshots(after, post_manifest['snapshot'])['match'], 'source_changed_after_migration')
        need(config_path.read_bytes() == config_bytes and state_path.read_bytes() == state_bytes
             and settings() == before_settings, 'configuration_changed_before_switch')
        switched = True  # A failed compose can still have replaced a container.
        compose(release, new_image, 'switch-api-edge')
        deploy.wait_for_service(config)
        actual = inspect_containers()
        need(actual['api']['image'] == new_image, 'actual_api_image_mismatch')
        need(any(dest == '/model' and source == str(MODEL_DIR)
                 for _, source, dest in actual['api']['mounts']), 'actual_model_mount_mismatch')
        mounts = actual['edge']['mounts']
        need(any(source == str(release / 'web') and dest == '/usr/share/nginx/html'
                 for _, source, dest in mounts), 'actual_web_release_mismatch')
        need(any(source == str(release / 'scene3d') and dest == '/usr/share/firelane/scene3d'
                 for _, source, dest in mounts), 'actual_scene3d_release_mismatch')
        need(actual['db'] == before_containers['db'], 'database_container_or_volume_changed')
        old_cert = [(kind, source, dest) for kind, source, dest in before_containers['edge']['mounts'] if kind == 'volume']
        need(old_cert == [(kind, source, dest) for kind, source, dest in mounts if kind == 'volume'], 'certificate_volumes_changed')
        need(config_path.read_bytes() == config_bytes and settings() == before_settings,
             'settings_changed')
        final_snapshot = docker.snapshot(actual['db']['id'], 'final_preservation', OUT)
        need(db.compare_snapshots(post_manifest['snapshot'], final_snapshot)['match'], 'database_changed_during_verification')
        need(state_path.read_bytes() == state_bytes, 'deploy_state_changed_before_verification')
        updated = {'commit': args.commit, 'release': str(release), 'image': new_image,
                   'previous': {k: state[k] for k in ('commit', 'release', 'image')}}
        state_written = True
        replace_file(state_path, (json.dumps(updated, sort_keys=True) + '\n').encode(), state_metadata)
        need(json.loads(state_path.read_bytes()) == updated, 'state_write_verification_failed')
        report.update(outcome='verified', migration_head=NEW_REVISION, model_dir=str(MODEL_DIR),
            database_container_and_volumes_preserved=True, certificate_volumes_preserved=True,
            settings_preserved=True, actual_image_and_mounts_verified=True,
            backup_before_raw_mismatches=restore_before['raw_mismatch_count'],
            backup_after_raw_mismatches=restore_after['raw_mismatch_count'],
            backup_before_mismatches=restore_before['mismatch_count'],
            backup_after_mismatches=restore_after['mismatch_count'],
            storage_object_inventory_verified=False)
    except deploy.CommandCleanupFailed:
        report.update(reason='command_cleanup_failed_manual_recovery_required',
                      database_migrations_completed=migrated, automatic_rollback_skipped=True)
        raise
    except BaseException as exc:
        report.update(reason=safe_reason(exc), database_migrations_completed=migrated)
        with (OUT / 'private-failure.log').open('a', encoding='utf-8') as handle:
            traceback.print_exc(file=handle)
        try:
            cleanup_admin_containers()
            if before_containers is not None:
                actual_revision = sorted(line for line in sql(
                    'SELECT version_num FROM firelane_meta.alembic_version ORDER BY version_num;',
                    'revision_during_recovery').decode().splitlines() if line.strip())
                report['actual_revision_during_recovery'] = actual_revision
                need(actual_revision in ([OLD_REVISION], [NEW_REVISION]),
                     'unexpected_revision_during_recovery')
                migrated = actual_revision == [NEW_REVISION]
                report['database_migrations_completed'] = migrated
            if switched:
                compose(old_release, state['image'], 'rollback-api-edge')
                deploy.wait_for_service(config)
            elif stopped:
                run(['docker', 'start', before_containers['api']['id']], 'restart-old-api', timeout=60)
                deploy.wait_for_service(config)
            if state_written:
                replace_file(state_path, state_bytes, state_metadata)
            need(state_path.read_bytes() == state_bytes, 'rollback_state_mismatch')
            if before_containers is not None:
                current = inspect_containers()
                need(current['api']['image'] == state['image'] and current['db'] == before_containers['db'],
                     'rollback_service_mismatch')
            report['original_application_recovered'] = True
            report['additive_database_changes_retained'] = migrated
        except BaseException as rollback_error:
            report['rollback_reason'] = safe_reason(rollback_error)
            report['original_application_recovered'] = False
        raise
    finally:
        json_file(OUT / 'upgrade-result.json', report)
        print(json.dumps(report, sort_keys=True), flush=True)
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
        lock.close()


if __name__ == '__main__':
    try:
        main()
    except BaseException as exc:
        print(json.dumps({'outcome': 'failed', 'reason': safe_reason(exc)}), flush=True)
        sys.exit(1)
