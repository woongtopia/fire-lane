"""Repeated worker safety with synthetic bytes only; no model or network is used."""
from __future__ import annotations

import hashlib
import io
import json
import os
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
import segment_photo as preview
import serve

FAKE_WORKER = r"""
import json
import os
import struct
import sys
import time
from pathlib import Path

def read_exact(size):
    chunks = bytearray()
    while len(chunks) < size:
        part = sys.stdin.buffer.read(size - len(chunks))
        if not part:
            raise EOFError
        chunks.extend(part)
    return bytes(chunks)

def write_frame(data):
    sys.stdout.buffer.write(struct.pack('>I', len(data)) + data)
    sys.stdout.buffer.flush()

def read_frame():
    size = struct.unpack('>I', read_exact(4))[0]
    return read_exact(size)

# One exchange = a {"photos": N} header frame, N photo frames, then one {"results": [...]} reply.
while True:
    try:
        photos = [read_frame() for _ in range(json.loads(read_frame())['photos'])]
    except EOFError:
        break
    if b'block' in photos:
        Path(sys.argv[1]).write_text('ready', encoding='utf-8')
        time.sleep(30)
    elif b'eof' in photos:
        break
    elif b'oversize' in photos:
        sys.stdout.buffer.write(struct.pack('>I', 1_000_000))
        sys.stdout.buffer.flush()
        time.sleep(30)
    elif b'invalid-json' in photos:
        write_frame(b'PRIVATE_SOURCE_NOT_JSON')
    elif b'wrong-count' in photos:
        write_frame(b'{"results":[]}')
    elif b'bad-code' in photos:
        write_frame(b'{"results":[{"code":true,"payload":{}}]}')
    elif b'bad-payload' in photos:
        write_frame(b'{"results":[{"code":0,"payload":[]}]}')
    else:
        write_frame(json.dumps({'results': [{
            'code': 1 if data == b'failure' else 2 if data == b'invalid-photo' else 0,
            'payload': {'pid': os.getpid(), 'value': data.decode('ascii'), 'batch': len(photos)},
        } for data in photos]}).encode('utf-8'))
"""


@pytest.fixture
def reusable_worker(tmp_path, monkeypatch):
    """Record actual children so failure tests also check their termination."""
    processes = []
    real_popen = serve.subprocess.Popen

    def recording_popen(*args, **kwargs):
        process = real_popen(*args, **kwargs)
        if FAKE_WORKER in args[0]:
            processes.append(process)
        return process

    monkeypatch.setattr(serve.subprocess, "Popen", recording_popen)
    marker = tmp_path / "synthetic-worker-ready.txt"
    worker = serve.ReusableSegmentationWorker(
        [sys.executable, "-B", "-u", "-c", FAKE_WORKER, str(marker)],
    )
    try:
        yield worker, processes, marker
    finally:
        worker.close()
        # Keep a failed assertion from leaving a test child behind.
        for process in processes:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)


def request_json(worker, data):
    code, encoded = worker.request(data, timeout=5, max_output=4096)
    return code, json.loads(encoded)


def test_reuses_one_process_and_analyzes_each_new_input(reusable_worker):
    worker, processes, _marker = reusable_worker
    first_code, first = request_json(worker, b"first-photo")
    second_code, second = request_json(worker, b"different-photo")
    assert first_code == second_code == 0
    assert first["pid"] == second["pid"]
    assert first["value"] == "first-photo"
    assert second["value"] == "different-photo"
    assert len(processes) == 1
    assert processes[0].poll() is None


def test_bad_photo_reply_keeps_worker_available(reusable_worker):
    worker, processes, _marker = reusable_worker
    bad_code, bad = request_json(worker, b"invalid-photo")
    good_code, good = request_json(worker, b"valid-photo")
    assert (bad_code, good_code) == (2, 0)
    assert bad["pid"] == good["pid"]
    assert good["value"] == "valid-photo"
    assert len(processes) == 1


def test_one_exchange_carries_several_photos_and_keeps_their_order(reusable_worker):
    worker, processes, _marker = reusable_worker
    replies = worker.request_many([b"first", b"invalid-photo", b"third"], timeout=5, max_output=4096)
    codes = [code for code, _output in replies]
    payloads = [json.loads(output) for _code, output in replies]
    assert codes == [0, 2, 0]
    assert [payload["value"] for payload in payloads] == ["first", "invalid-photo", "third"]
    assert {payload["batch"] for payload in payloads} == {3}
    assert len({payload["pid"] for payload in payloads}) == 1
    assert len(processes) == 1 and processes[0].poll() is None


def test_inference_failure_in_a_batch_discards_the_worker(reusable_worker):
    worker, processes, _marker = reusable_worker
    replies = worker.request_many([b"first", b"failure"], timeout=5, max_output=4096)
    assert [code for code, _output in replies] == [0, 1]
    assert processes[0].poll() is not None
    code, recovered = request_json(worker, b"recovered-photo")
    assert code == 0 and recovered["batch"] == 1
    assert len(processes) == 2


@pytest.mark.parametrize("photos", [[], [b"p"] * (preview.MAX_BATCH_PHOTOS + 1), [b"ok", b""]])
def test_batch_outside_limits_is_refused_before_starting_a_worker(reusable_worker, photos):
    worker, processes, _marker = reusable_worker
    with pytest.raises(serve.LocalAnalysisError) as error:
        worker.request_many(photos, timeout=5)
    assert error.value.status == 413
    assert processes == []


def test_each_photo_result_is_bounded_by_max_output(reusable_worker):
    worker, processes, _marker = reusable_worker
    with pytest.raises(serve.LocalAnalysisError) as error:
        worker.request_many([b"s", b"long" * 40], timeout=5, max_output=100)
    assert error.value.status == 502
    assert processes[0].poll() is not None
    replies = worker.request_many([b"s", b"t"], timeout=5, max_output=100)
    assert [code for code, _output in replies] == [0, 0]


@pytest.mark.parametrize("input_data", [
    b"eof", b"oversize", b"invalid-json", b"wrong-count", b"bad-code", b"bad-payload",
])
def test_broken_response_discards_process_and_next_request_recovers(reusable_worker, input_data):
    worker, processes, _marker = reusable_worker
    _, first = request_json(worker, b"first-photo")
    old_process = processes[0]
    with pytest.raises(serve.LocalAnalysisError) as error:
        worker.request(input_data, timeout=5, max_output=4096)
    assert error.value.status == 502
    assert "PRIVATE_SOURCE" not in str(error.value)
    assert old_process.poll() is not None
    code, recovered = request_json(worker, b"recovered-photo")
    assert code == 0
    assert recovered["value"] == "recovered-photo"
    assert recovered["pid"] != first["pid"]
    assert len(processes) == 2


def test_timeout_discards_process_and_next_request_recovers(reusable_worker):
    worker, processes, _marker = reusable_worker
    request_json(worker, b"first-photo")
    old_process = processes[0]
    with pytest.raises(serve.LocalAnalysisError) as error:
        worker.request(b"block", timeout=0.2, max_output=4096)
    assert error.value.status == 504
    assert old_process.poll() is not None
    code, recovered = request_json(worker, b"recovered-photo")
    assert code == 0 and recovered["value"] == "recovered-photo"
    assert len(processes) == 2


def test_inference_failure_discards_unhealthy_worker(reusable_worker):
    worker, processes, _marker = reusable_worker
    code, failed = request_json(worker, b"failure")
    assert code == 1
    assert processes[0].poll() is not None
    code, recovered = request_json(worker, b"recovered-photo")
    assert code == 0
    assert failed["pid"] != recovered["pid"]
    assert len(processes) == 2


def test_missing_python_is_reported_without_exposing_command(tmp_path):
    worker = serve.ReusableSegmentationWorker([str(tmp_path / "PRIVATE_MISSING_PYTHON")])
    try:
        with pytest.raises(serve.LocalAnalysisError) as error:
            worker.request(b"photo", timeout=5)
        assert error.value.status == 503
        assert "PRIVATE_MISSING_PYTHON" not in str(error.value)
    finally:
        worker.close()


def test_kill_permission_error_closes_service_and_blocks_reuse_or_respawn(monkeypatch):
    calls = []

    class DeniedProcess:
        pid = 424242  # Synthetic identifier; no OS command is executed.

        def poll(self):
            return None

        def kill(self):
            calls.append("kill")
            raise PermissionError("PRIVATE_PROCESS_DETAILS")

    def denied_taskkill(command, **kwargs):
        assert command == ["taskkill", "/PID", "424242", "/T", "/F"]
        calls.append("taskkill")
        return subprocess.CompletedProcess(command, 1)

    def unexpected_start(*args, **kwargs):
        pytest.fail("an uncleanly stopped worker must not start or probe another process")

    def denied_killpg(pid, sig):
        assert (pid, sig) == (424242, signal.SIGKILL)
        calls.append("killpg")
        raise PermissionError("PRIVATE_PROCESS_DETAILS")

    monkeypatch.setattr(serve.subprocess, "run", denied_taskkill)
    if os.name == "posix":
        monkeypatch.setattr(serve.os, "killpg", denied_killpg)
    monkeypatch.setattr(serve, "_start_worker", unexpected_start)
    service = serve.LocalSegmentationService()
    worker = service._analysis_worker
    process = DeniedProcess()
    worker.process = process
    with pytest.raises(serve.LocalAnalysisError) as error:
        worker.discard()
    assert error.value.status == 503
    assert "PRIVATE_PROCESS_DETAILS" not in str(error.value)
    assert worker.closed
    assert worker.process is process
    with pytest.raises(serve.LocalAnalysisError) as closed_error:
        worker.request(b"must-not-reuse", timeout=0.1)
    assert closed_error.value.status == 503
    assert service.check_ready()[0] is False
    with pytest.raises(serve.LocalAnalysisError) as close_error:
        service.close()
    assert close_error.value.status == 503
    assert calls == (["taskkill", "kill"] if os.name == "nt" else ["killpg"])


def test_close_interrupts_blocked_request_and_prevents_respawn(reusable_worker):
    worker, processes, marker = reusable_worker
    request_json(worker, b"first-photo")
    errors = []

    def blocked_request():
        try:
            worker.request(b"block", timeout=30)
        except serve.LocalAnalysisError as error:
            errors.append(error)

    request_thread = threading.Thread(target=blocked_request, daemon=True)
    request_thread.start()
    deadline = time.monotonic() + 5
    while not marker.exists() and time.monotonic() < deadline:
        time.sleep(0.01)
    assert marker.exists(), "synthetic child did not receive the blocking request"
    close_thread = threading.Thread(target=worker.close, daemon=True)
    close_thread.start()
    close_thread.join(timeout=8)
    request_thread.join(timeout=2)
    assert not close_thread.is_alive(), "close waited for the blocked exchange lock"
    assert not request_thread.is_alive()
    assert len(errors) == 1
    assert processes[0].poll() is not None
    with pytest.raises(serve.LocalAnalysisError):
        worker.request(b"must-not-start", timeout=5)
    worker.close()  # Repeated cleanup is safe.
    assert len(processes) == 1


def test_real_web_server_close_ends_its_analysis_child(reusable_worker, tmp_path):
    worker, processes, _marker = reusable_worker
    with serve.make_server("127.0.0.1", 0, model_dir=tmp_path / "unused-model") as server:
        server.segmentation._analysis_worker.close()
        server.segmentation._analysis_worker = worker
        code, result = request_json(worker, b"synthetic-photo")
        assert code == 0 and result["value"] == "synthetic-photo"
        assert processes[0].poll() is None
    assert processes[0].poll() is not None
    with pytest.raises(serve.LocalAnalysisError) as error:
        request_json(worker, b"cannot-respawn-after-server-close")
    assert error.value.status == 503
    assert len(processes) == 1


@pytest.mark.skipif(os.name != "nt", reason="Windows launcher and inherited pipe regression")
def test_exited_launcher_with_blocked_child_fails_bounded_and_never_respawns(tmp_path, monkeypatch):
    import ctypes
    from ctypes import wintypes

    # Keep an OS handle to this test's exact child, including for assertion failures.
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.TerminateProcess.argtypes = (wintypes.HANDLE, wintypes.UINT)
    kernel.TerminateProcess.restype = wintypes.BOOL
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    kernel.CloseHandle.restype = wintypes.BOOL
    child_pid_file = tmp_path / "synthetic-orphan.pid"
    launcher = """
import os, subprocess, sys
from pathlib import Path
child = subprocess.Popen(
    [sys._base_executable, '-B', '-c', 'import time; time.sleep(60)'],
    stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr,
    creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
)
Path(sys.argv[1]).write_text(str(child.pid), encoding='ascii')
os._exit(0)
"""
    launches = []
    real_start = serve._start_worker

    def count_launch(command, **kwargs):
        process = real_start(command, **kwargs)
        launches.append(process)
        return process

    monkeypatch.setattr(serve, "_start_worker", count_launch)
    worker = serve.ReusableSegmentationWorker(
        [sys._base_executable, "-B", "-c", launcher, str(child_pid_file)],
    )
    failures = []

    def request():
        try:
            worker.request(b"synthetic-photo", timeout=0.5)
        except serve.LocalAnalysisError as error:
            failures.append(error)

    thread = threading.Thread(target=request, daemon=True)
    child_pid = None
    child_handle = None
    try:
        thread.start()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if child_pid_file.exists():
                raw_pid = child_pid_file.read_text(encoding="ascii")
                if raw_pid:
                    child_pid = int(raw_pid)
                    break
            time.sleep(0.01)
        assert child_pid is not None, "synthetic launcher did not record its child"
        child_handle = kernel.OpenProcess(0x00100001, False, child_pid)  # SYNCHRONIZE | TERMINATE
        assert child_handle
        launches[0].wait(timeout=5)
        assert kernel.WaitForSingleObject(child_handle, 0) == 258  # Child still holds the pipes.
        thread.join(timeout=13)
        assert not thread.is_alive(), "cleanup blocked while closing a live inherited pipe"
        assert len(failures) == 1 and failures[0].status == 503
        assert "synthetic" not in str(failures[0])
        with pytest.raises(serve.LocalAnalysisError) as close_error:
            worker.close()
        assert close_error.value.status == 503
        with pytest.raises(serve.LocalAnalysisError) as closed_error:
            worker.request(b"must-not-respawn", timeout=0.5)
        assert closed_error.value.status == 503
        assert len(launches) == 1
    finally:
        if child_pid is not None:
            try:
                subprocess.run(
                    ["taskkill", "/PID", str(child_pid), "/T", "/F"],
                    capture_output=True, check=False, timeout=5,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
            finally:
                if child_handle:
                    if kernel.WaitForSingleObject(child_handle, 1000) == 258:
                        kernel.TerminateProcess(child_handle, 1)
                    stopped = kernel.WaitForSingleObject(child_handle, 5000)
                    kernel.CloseHandle(child_handle)
                    assert stopped == 0, "synthetic child cleanup did not finish"
        thread.join(timeout=6)
        for process in launches:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=5)
        try:
            worker.close()
        except serve.LocalAnalysisError:
            pass  # Cleanup failure intentionally keeps this service permanently closed.


def _posix_process_alive(pid):
    try:
        os.kill(pid, 0)
        if sys.platform == "linux":
            # Read directly: init can reap a zombie after kill(pid, 0). An
            # exists() check would turn that disappearance into a live result.
            state = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
            return state != "Z"
    except (ProcessLookupError, FileNotFoundError):
        return False
    return True  # Other POSIX systems do not provide Linux /proc records.


@pytest.mark.skipif(sys.platform != "linux", reason="Linux /proc reap boundary")
def test_linux_process_probe_stays_stopped_when_zombie_is_reaped(monkeypatch):
    states = iter(["S", "Z", None])
    probes = []

    def kill_probe(pid, sig):
        assert (pid, sig) == (424242, 0)
        probes.append(pid)  # Synthetic PID only; no OS signal is sent.

    def read_stat(path, *args, **kwargs):
        assert path == Path("/proc/424242/stat")
        state = next(states)
        if state is None:
            raise FileNotFoundError("init reaped the zombie after kill(pid, 0)")
        return f"424242 (synthetic-python) {state} 1 424241 424241"

    monkeypatch.setattr(os, "kill", kill_probe)
    monkeypatch.setattr(Path, "read_text", read_stat)
    assert _posix_process_alive(424242)
    assert not _posix_process_alive(424242)
    assert not _posix_process_alive(424242)
    assert len(probes) == 3


@pytest.mark.skipif(os.name != "posix", reason="POSIX worker process groups")
@pytest.mark.parametrize("launcher_exits", [False, True])
@pytest.mark.parametrize("stop", ["timeout", "close"])
def test_posix_wrapper_children_are_stopped(tmp_path, launcher_exits, stop):
    """A non-exec launcher must not leave a pipe-owning child after cleanup."""
    marker = tmp_path / "synthetic-child-ready.txt"
    pid_file = tmp_path / "synthetic-child.pid"
    launcher = """
import os, subprocess, sys, time
from pathlib import Path
child = subprocess.Popen(
    [sys.executable, '-B', '-u', '-c', sys.argv[1], sys.argv[2]],
    stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr,
)
Path(sys.argv[3]).write_text(str(child.pid), encoding='ascii')
if sys.argv[4] == 'exit':
    while not Path(sys.argv[2]).exists():
        time.sleep(0.01)
    os._exit(0)
child.wait()
"""
    worker = serve.ReusableSegmentationWorker([
        sys.executable, "-B", "-c", launcher, FAKE_WORKER, str(marker), str(pid_file),
        "exit" if launcher_exits else "wait",
    ])
    failures = []

    def request():
        try:
            worker.request(b"block", timeout=5 if stop == "close" else 1, max_output=4096)
        except serve.LocalAnalysisError as error:
            failures.append(error)

    thread = threading.Thread(target=request, daemon=True)
    child_pid = None
    try:
        thread.start()
        deadline = time.monotonic() + 5
        while not marker.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert marker.exists(), "synthetic child did not receive the request"
        child_pid = int(pid_file.read_text(encoding="ascii"))
        process = worker.process
        if launcher_exits:
            process.wait(timeout=5)
        if stop == "close":
            worker.close()
        thread.join(timeout=8)
        assert not thread.is_alive(), "worker cleanup left an exchange blocked"
        assert len(failures) == 1
        assert process.poll() is not None
        assert worker.process is None and worker._io_thread is None
        deadline = time.monotonic() + 5
        while _posix_process_alive(child_pid) and time.monotonic() < deadline:
            time.sleep(0.01)
        assert not _posix_process_alive(child_pid), "launcher child survived cleanup"
        if stop == "timeout":
            assert failures[0].status == 504 and not worker.closed
            # Use the actual interpreter for the next exchange, not another wrapper.
            worker.command = [sys.executable, "-B", "-u", "-c", FAKE_WORKER, str(marker)]
            code, recovered = request_json(worker, b"recovered-photo")
            assert code == 0 and recovered["value"] == "recovered-photo"
        else:
            assert worker.closed
            with pytest.raises(serve.LocalAnalysisError):
                worker.request(b"must-not-respawn", timeout=0.1)
    finally:
        # Also clean up the exact test child if an assertion fails on old code.
        if child_pid is None and pid_file.exists():
            child_pid = int(pid_file.read_text(encoding="ascii"))
        if child_pid is not None:
            try:
                os.kill(child_pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        thread.join(timeout=6)
        try:
            worker.close()
        except serve.LocalAnalysisError:
            pass


class ShortReadStream(io.BytesIO):
    def read(self, size=-1):
        return super().read(min(size, 2) if size >= 0 else 2)


def test_frames_preserve_boundaries_with_short_reads_and_clean_eof():
    stream = io.BytesIO()
    preview.write_frame(stream, b"first")
    preview.write_frame(stream, b"second")
    reading = ShortReadStream(stream.getvalue())
    assert preview.read_frame(reading, 6) == b"first"
    assert preview.read_frame(reading, 6) == b"second"
    assert preview.read_frame(reading, 6) is None


@pytest.mark.parametrize("raw", [b"\x00", b"\x00\x00\x00\x03ab", b"\x00\x00\x00\x07"])
def test_truncated_or_oversized_frame_is_rejected(raw):
    with pytest.raises(ValueError):
        preview.read_frame(io.BytesIO(raw), 6)


class FakeLabels:
    def __init__(self, label):
        self.label = label

    def reshape(self, _shape):
        return [self.label] * 4


class FakePhoto:
    width = height = 2

    def __init__(self, data):
        self.data = data
        self.closed = False

    def close(self):
        self.closed = True


@pytest.fixture
def fake_model(tmp_path, monkeypatch):
    """Stand-in model files, decoder and batch inference; records every load and model call."""
    for name in preview.MODEL_FILES:
        (tmp_path / name).write_bytes(b"synthetic")
    state = SimpleNamespace(loads=0, batches=[], opened=[], fail=None, model_dir=tmp_path,
                            change_during_load=False)

    def load_photo_bytes(data):
        if data.startswith(b"PRIVATE_BAD"):
            raise preview.PreviewError("PRIVATE_DECODE_PATH must not be exposed")
        if data.startswith(b"PRIVATE_CRASH"):
            raise SyntaxError("PRIVATE_DECODER_DETAIL")  # A decoder error load_photo_bytes does not wrap.
        if data.startswith(b"PRIVATE_MEMORY"):
            raise MemoryError("PRIVATE_ALLOCATION_DETAIL")
        photo = FakePhoto(data)
        state.opened.append(photo)
        return photo, {"sha256": hashlib.sha256(data).hexdigest(), "width": 2, "height": 2}

    def load_model(model_dir):
        state.loads += 1
        if state.change_during_load:
            state.change_during_load = False
            (model_dir / "model.safetensors").write_bytes(b"swapped while loading")
        return ("processor", f"model-{state.loads}")

    def infer_label_batch(photos, loaded):
        state.batches.append(([photo.data for photo in photos], loaded))
        if state.fail:
            raise state.fail
        return [FakeLabels(13 if photo.data.startswith(b"car") else 0) for photo in photos], 0.25

    monkeypatch.setattr(preview, "load_photo_bytes", load_photo_bytes)
    monkeypatch.setattr(preview, "verify_model_files", lambda model_dir: None)
    monkeypatch.setattr(preview, "load_model", load_model)
    monkeypatch.setattr(preview, "infer_label_batch", infer_label_batch)
    return state


def run_stream(model_dir, *exchanges):
    incoming = io.BytesIO()
    for photos in exchanges:
        preview.write_batch(incoming, photos)
    incoming.seek(0)
    outgoing = io.BytesIO()
    code = preview.stream_worker(model_dir, incoming, outgoing)
    outgoing.seek(0)
    replies = []
    while (frame := preview.read_frame(outgoing, 1 << 20)) is not None:
        replies.append(json.loads(frame)["results"])
    return code, replies, outgoing.getvalue().decode("latin-1")  # Frame lengths are raw bytes.


def test_stream_worker_segments_a_batch_together_and_isolates_a_bad_photo(fake_model):
    code, replies, raw = run_stream(fake_model.model_dir, [b"road", b"PRIVATE_BAD_PHOTO", b"car"])
    assert code == 0
    [results] = replies
    assert [item["code"] for item in results] == [0, 2, 0]
    road, car = results[0]["payload"], results[2]["payload"]
    assert road["source"]["sha256"] == hashlib.sha256(b"road").hexdigest()
    assert road["mask"]["runs"] == [[0, 4]] and car["mask"]["runs"] == [[13, 4]]
    assert road["inference_seconds"] == car["inference_seconds"] == 0.25
    assert fake_model.batches == [([b"road", b"car"], ("processor", "model-1"))]
    assert all(photo.closed for photo in fake_model.opened)
    assert "PRIVATE" not in raw


def test_stream_worker_loads_the_model_once_until_a_model_file_changes(fake_model):
    code, replies, _raw = run_stream(fake_model.model_dir, [b"first"], [b"second", b"third"])
    assert code == 0 and len(replies) == 2
    assert fake_model.loads == 1
    assert [loaded for _photos, loaded in fake_model.batches] == [("processor", "model-1")] * 2

    (fake_model.model_dir / "model.safetensors").write_bytes(b"replaced weights")
    run_stream(fake_model.model_dir, [b"after-change"])
    assert fake_model.loads == 2


def test_unexpected_decoder_error_fails_only_that_photo(fake_model):
    code, replies, raw = run_stream(fake_model.model_dir, [b"road", b"PRIVATE_CRASH"], [b"next"])
    assert code == 0
    assert [item["code"] for item in replies[0]] == [0, 2]
    assert [item["code"] for item in replies[1]] == [0]
    assert fake_model.loads == 1
    assert "PRIVATE" not in raw


def test_memory_error_while_decoding_restarts_the_worker(fake_model):
    code, replies, raw = run_stream(fake_model.model_dir, [b"road", b"PRIVATE_MEMORY"], [b"never"])
    assert code == 1
    assert replies == [[{"code": 1, "payload": preview.INFERENCE_ERROR}] * 2]
    assert fake_model.batches == []
    assert all(photo.closed for photo in fake_model.opened)
    assert "PRIVATE" not in raw


def test_model_files_changed_while_loading_are_not_kept(fake_model):
    fake_model.change_during_load = True
    code, replies, _raw = run_stream(fake_model.model_dir, [b"first"], [b"second"])
    assert code == 0
    assert [item["code"] for item in replies[0]] == [2]
    assert [item["code"] for item in replies[1]] == [0]
    assert fake_model.loads == 2  # Loaded again, and checked again, for the next exchange.
    assert [photos for photos, _loaded in fake_model.batches] == [[b"second"]]


def test_stream_worker_hides_unexpected_error_and_stops(fake_model):
    fake_model.fail = RuntimeError("PRIVATE_MODEL_PATH")
    code, replies, raw = run_stream(fake_model.model_dir, [b"first", b"second"], [b"never"])
    assert code == 1
    assert replies == [[{"code": 1, "payload": preview.INFERENCE_ERROR}] * 2]
    assert [photos for photos, _loaded in fake_model.batches] == [[b"first", b"second"]]
    assert "PRIVATE" not in raw


def test_stream_worker_reports_missing_model_per_photo_and_keeps_running(fake_model):
    (fake_model.model_dir / "config.json").unlink()
    code, replies, _raw = run_stream(fake_model.model_dir, [b"first", b"second"])
    assert code == 0
    assert [item["code"] for item in replies[0]] == [2, 2]
    assert fake_model.loads == 0 and fake_model.batches == []


@pytest.mark.parametrize("header", [b'{"photos":0}', b'{"photos":5}', b'{"photos":"2"}', b"[]", b"not-json"])
def test_stream_worker_rejects_a_batch_header_outside_the_contract(tmp_path, header):
    incoming = io.BytesIO()
    preview.write_frame(incoming, header)
    incoming.seek(0)
    with pytest.raises(ValueError):
        preview.stream_worker(tmp_path, incoming, io.BytesIO())


def test_stream_worker_rejects_a_batch_missing_its_photos(tmp_path):
    incoming = io.BytesIO()
    preview.write_frame(incoming, b'{"photos":2}')
    preview.write_frame(incoming, b"only-one")
    incoming.seek(0)
    with pytest.raises(ValueError):
        preview.stream_worker(tmp_path, incoming, io.BytesIO())


class RecordingWorker:
    """Replaces the process exchange; answers each photo by its bytes."""

    def __init__(self, fail_on_call=None):
        self.calls = []
        self.fail_on_call = fail_on_call
        self.discarded = 0

    def request_many(self, photos, *, timeout):
        self.calls.append((list(photos), timeout))
        if len(self.calls) == self.fail_on_call:
            raise serve.LocalAnalysisError(504, "timeout")
        replies = []
        for data in photos:
            if data == b"bad":
                replies.append((2, b'{"error":"x"}'))
            else:
                source = {"sha256": hashlib.sha256(data).hexdigest(), "width": 2, "height": 2}
                replies.append((0, json.dumps(preview.build_preview(source, [0] * 4, 0.1)).encode()))
        return replies

    def discard(self):
        self.discarded += 1

    def close(self):
        pass


@pytest.fixture
def batch_service(monkeypatch):
    service = serve.LocalSegmentationService()
    service._analysis_worker.close()
    monkeypatch.setattr(service, "check_ready", lambda: (True, "ready"))
    return service


def test_analyze_many_splits_into_worker_sized_exchanges(batch_service):
    batch_service._analysis_worker = worker = RecordingWorker()
    photos = [f"photo-{index}".encode() for index in range(preview.MAX_BATCH_PHOTOS + 2)]
    photos[1] = b"bad"
    replies = batch_service.analyze_many(photos, timeout=7)
    assert [len(chunk) for chunk, _timeout in worker.calls] == [preview.MAX_BATCH_PHOTOS, 2]
    assert [timeout for _chunk, timeout in worker.calls] == [7 * preview.MAX_BATCH_PHOTOS, 7 * 2]
    assert isinstance(replies[1], serve.LocalAnalysisError) and replies[1].status == 422
    assert [reply["source"]["sha256"] for index, reply in enumerate(replies) if index != 1] == [
        hashlib.sha256(photo).hexdigest() for index, photo in enumerate(photos) if index != 1]


@pytest.mark.parametrize("bad", [b"", b"x" * (preview.MAX_PHOTO_BYTES + 1)], ids=["empty", "oversized"])
def test_analyze_many_fails_an_empty_or_oversized_photo_alone(batch_service, bad):
    batch_service._analysis_worker = worker = RecordingWorker()
    photos = [b"one", bad, b"three"]
    replies = batch_service.analyze_many(photos)
    assert worker.calls == [([b"one", b"three"], serve.WORKER_TIMEOUT_SECONDS * 2)]
    assert isinstance(replies[1], serve.LocalAnalysisError) and replies[1].status == 413
    assert [replies[0]["source"]["sha256"], replies[2]["source"]["sha256"]] == [
        hashlib.sha256(b"one").hexdigest(), hashlib.sha256(b"three").hexdigest()]


def test_analyze_many_gives_a_failed_exchange_error_to_its_and_later_photos(batch_service):
    batch_service._analysis_worker = worker = RecordingWorker(fail_on_call=2)
    photos = [f"photo-{index}".encode() for index in range(preview.MAX_BATCH_PHOTOS * 2 + 1)]
    replies = batch_service.analyze_many(photos)
    first = preview.MAX_BATCH_PHOTOS
    assert all(isinstance(reply, dict) for reply in replies[:first])
    assert all(isinstance(reply, serve.LocalAnalysisError) and reply.status == 504
               for reply in replies[first:])
    assert len(worker.calls) == 2  # The photos after the failed exchange are not sent.


def test_analyze_keeps_the_single_photo_errors(batch_service):
    batch_service._analysis_worker = RecordingWorker()
    with pytest.raises(serve.LocalAnalysisError) as error:
        batch_service.analyze(b"bad")
    assert error.value.status == 422
    assert batch_service.analyze(b"good")["source"]["sha256"] == hashlib.sha256(b"good").hexdigest()


def test_analyze_many_refuses_the_whole_call_when_the_service_is_not_ready(monkeypatch):
    service = serve.LocalSegmentationService()
    service._analysis_worker.close()
    monkeypatch.setattr(service, "check_ready", lambda: (False, "not ready"))
    with pytest.raises(serve.LocalAnalysisError) as error:
        service.analyze_many([b"one", b"two"])
    assert error.value.status == 503
    assert service.analyze_many([]) == []


REAL_MODEL = os.environ.get("FIRE_LANE_SEGFORMER_MODEL")
DEMO_PHOTOS = sorted((Path(__file__).resolve().parents[1] / "web/assets/demo/cctv").glob("photo-47*.jpg"))[:3]


@pytest.mark.skipif(not REAL_MODEL or not preview.runtime_available() or len(DEMO_PHOTOS) < 3,
                    reason="set FIRE_LANE_SEGFORMER_MODEL to the pinned B2 folder in a torch environment")
def test_real_model_batch_matches_one_photo_at_a_time():
    """#418 완료 조건: 같은 사진을 묶어 돌린 분할이 한 장씩 돌린 분할과 픽셀까지 같다."""
    resident = preview.ResidentModel(Path(REAL_MODEL))
    photos = [path.read_bytes() for path in DEMO_PHOTOS]
    single = [preview.run_many([data], resident)[0] for data in photos]
    batch = preview.run_many(photos, resident)
    assert [code for code, _payload in single] == [code for code, _payload in batch] == [0, 0, 0]
    for (_code, one), (_code2, many) in zip(single, batch, strict=True):
        assert one["source"] == many["source"]
        assert one["mask"] == many["mask"]
