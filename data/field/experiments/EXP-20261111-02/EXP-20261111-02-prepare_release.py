"""PR450 phase A: prepare the dev 23de477e release on EC2 without touching the running service.

Mirrors the file/link/image part of deploy_ec2_release.deploy(). It writes the verified
package into /opt/firelane/releases/<commit>/code, links the shared .env/.secrets, and
builds firelane-api-ai:<commit> when the image inputs differ from the current release.
It never recreates api/edge, never changes the DB and never writes the deploy state.
"""
import argparse
import fcntl
import hashlib
import importlib.util
import json
import os
import re
import shutil
import sys
from pathlib import Path

sys.dont_write_bytecode = True
OUT_NAME = 'prepared.json'
OLD_COMMIT = 'd3eb752e0b25dc33f40789a6091df8a85f7e1b1c'
NEW_COMMIT = '23de477ecbb1bf6b8c048da3895c1b4049e3c801'


def need(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def load_module(name, path, expected_sha):
    need(path.is_file() and not path.is_symlink(), 'helper_path_invalid')
    need(sha(path.read_bytes()) == expected_sha, 'helper_hash_mismatch')
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def safe_reason(exc):
    value = str(exc)
    return value if re.fullmatch(r'[a-z0-9_]+', value) else type(exc).__name__


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--commit', required=True)
    parser.add_argument('--stage', required=True, type=Path)
    parser.add_argument('--deploy-helper-sha256', required=True)
    args = parser.parse_args()
    need(os.geteuid() == 0, 'root_required')
    need(args.commit == NEW_COMMIT, 'unexpected_target_commit')
    os.umask(0o077)
    stage = args.stage.resolve(strict=True)
    deploy = load_module('deploy_prepare', stage / 'deploy_ec2_release.py', args.deploy_helper_sha256)
    config = json.loads(Path('/etc/firelane/dev-deploy.json').read_bytes())
    state_path = Path(config['state_file'])
    need(state_path == Path('/etc/firelane/dev-deploy-state.json'), 'unexpected_state_path')
    lock = state_path.with_suffix('.lock').open('a')
    fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    state = json.loads(state_path.read_bytes())
    need(state['commit'] == OLD_COMMIT, 'baseline_commit_changed')
    release_root = Path(config['release_root']).resolve(strict=True)
    previous = Path(state['release']).resolve(strict=True)
    need(previous.is_relative_to(release_root) and previous.is_dir(), 'previous_release_outside_root')
    need(state['commit'] != args.commit, 'already_current')
    report = {'outcome': 'failed', 'commit': args.commit, 'stage': str(stage),
              'deploy_helper_sha256': args.deploy_helper_sha256, 'existing_service_preserved': True}
    try:
        members = deploy.verified_members(stage, args.commit)
        release = release_root / args.commit / 'code'
        need(release.resolve() == release and not (release_root / args.commit).is_symlink(), 'linked_release_refused')
        if release.exists():
            need(all((release / name).is_file() and not (release / name).is_symlink()
                     and (release / name).read_bytes() == data
                     for name, data in members.items()), 'existing_release_differs')
            report['release_reused'] = True
        else:
            release.mkdir(parents=True)
            for name, data in members.items():
                target = release / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
            report['release_reused'] = False
        # Only verified code files/parents receive public read/traverse modes. Do not
        # chmod through .env/.secrets links or alter shared configuration permissions.
        code_directories = {release.parent, release}
        for name in members:
            target = release / name
            need(target.is_file() and not target.is_symlink(), 'linked_package_file_refused')
            parent = target.parent
            while parent != release.parent:
                need(not parent.is_symlink(), 'linked_package_directory_refused')
                code_directories.add(parent)
                parent = parent.parent
            target.chmod(0o644)
        for directory in code_directories:
            need(not directory.is_symlink(), 'linked_package_directory_refused')
            directory.chmod(0o755)
        report['code_permissions_verified'] = True
        for name, source in (('.env', config['env_file']), ('.secrets', config['secrets_dir'])):
            target = release / name
            source = Path(source).resolve(strict=True)
            if target.is_symlink():
                need(target.resolve() == source, 'configuration_link_changed')
            else:
                need(not target.exists(), 'configuration_overwrite_refused')
                target.symlink_to(source, target_is_directory=source.is_dir())
        report['release'] = str(release)
        report['package_verified'] = True
        project = config['project']
        need(re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,62}', project), 'invalid_project')
        containers = deploy.run_command(['docker', 'ps', '-q', '--filter',
            'label=com.docker.compose.project=' + project, '--filter',
            'label=com.docker.compose.service=db'], timeout=deploy.CONTAINER_LOOKUP_SECONDS)
        need(containers.strip(), 'existing_database_not_running')
        environment = dict(os.environ, FIRELANE_API_AI_IMAGE=state['image'])

        def compose(*extra, timeout):
            command = ['docker', 'compose', '--project-name', project, '--env-file', config['env_file']]
            for name in deploy.COMPOSE_FILES:
                command += ['-f', str(release / name)]
            return deploy.run_command([*command, '--profile', 'api', *extra], cwd=release,
                                      env=environment, timeout=timeout)

        compose('config', '--quiet', timeout=deploy.COMPOSE_CONFIG_SECONDS)
        new_image = 'firelane-api-ai:' + args.commit
        if deploy.image_fingerprint(release) != deploy.image_fingerprint(previous):
            minimum = config.get('min_free_bytes', deploy.DEFAULT_MIN_FREE_BYTES)
            need(type(minimum) is int and minimum >= 0, 'invalid_minimum_free_space')
            need(shutil.disk_usage(release_root).free >= minimum, 'insufficient_build_disk_space')
            environment['FIRELANE_API_AI_IMAGE'] = new_image
            compose('build', 'api', timeout=deploy.IMAGE_BUILD_SECONDS)
            report['image_changed'] = True
        else:
            new_image = state['image']
            report['image_changed'] = False
        deploy.run_command(['docker', 'image', 'inspect', new_image], timeout=10)
        report['image'] = new_image
        report['outcome'] = 'prepared'
    except BaseException as exc:
        report['reason'] = safe_reason(exc)
        raise
    finally:
        out = stage / OUT_NAME
        out.write_text(json.dumps(report, sort_keys=True) + '\n', encoding='utf-8')
        out.chmod(0o600)
        print(json.dumps(report, sort_keys=True), flush=True)
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
        lock.close()


if __name__ == '__main__':
    try:
        main()
    except BaseException as exc:
        print(json.dumps({'outcome': 'failed', 'reason': safe_reason(exc)}), flush=True)
        sys.exit(1)
