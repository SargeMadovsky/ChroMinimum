"""Measure an isolated CM startup or regular-extensions160 run. Requires benchmark psutil."""
import json
import re
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / '.local/benchmark-python'))
import psutil

# CM closes its startup smoke window at five seconds. The page's self-report
# can arrive past three seconds on a fresh profile with large filter lists.
SAMPLE_AT_SECONDS = 4.0


def sample(pid):
    root = psutil.Process(pid)
    if root.name().lower() != 'chrominimum.exe' or '--smoke-test' not in root.cmdline():
        raise RuntimeError('Expected a CM smoke process')
    start = root.create_time()
    time.sleep(max(0.0, start + SAMPLE_AT_SECONDS - time.time()))
    return totals(root, start, SAMPLE_AT_SECONDS)


def minute(pid):
    runner = psutil.Process().parent()
    root = psutil.Process(pid)
    if runner is None or root.ppid() != runner.pid or runner.name().lower() != 'node.exe':
        raise RuntimeError('Expected a browser started by the test runner')
    args = runner.cmdline()
    script = Path(__file__).resolve().with_name('test-extensions160.cjs')
    if (len(args) < 7 or (Path(runner.cwd()) / args[1]).resolve() != script
            or '--measure-minute' not in args or '--measure' not in args
            or (Path(runner.cwd()) / args[2]).resolve() != Path(root.exe()).resolve()):
        raise RuntimeError('Unexpected startup test runner')
    flags = root.cmdline()
    if (root.name().lower() != 'chrominimum.exe' or '--test-cdp' in flags
            or not {'--smoke-test', '--test-startup-marks', '--test-extensions-inspect'}.issubset(flags)):
        raise RuntimeError('Expected the dedicated startup process')
    start = root.create_time()
    readings = []
    for target in (4, 15, 30, 60):
        time.sleep(max(0.0, start + target - time.time()))
        if not root.is_running():
            raise RuntimeError('Startup process closed before the end of the test')
        readings.append(totals(root, start, target, breakdown=True))
    return readings


def regular(pid, seconds=None):
    # Only the regular test runner can sample its own disposable browser.
    # Do not accept a path to a browser or a pre-existing profile.
    runner = psutil.Process().parent()
    root = psutil.Process(pid)
    if runner is None or root.ppid() != runner.pid or runner.name().lower() != 'node.exe':
        raise RuntimeError('Expected two direct children of the Node test runner')
    args = runner.cmdline()
    script = Path(__file__).resolve().with_name('regular-extensions160.cjs')
    soak = '--measure-soak' in args
    single = '--measure-ubo' in args
    load = [int(arg.split('=')[1]) for arg in args if re.fullmatch(r'--load-minutes=[1-9][0-9]{0,2}', arg)]
    active = len(load) == 1 and load[0] <= 240
    targets = (4, 15, 30, 60) if single else (15, 120, 300, 600)
    if active:
        targets = (15, 30, *range(60, 60 * load[0] + 1, 60))
    if (len(args) < 5 or (Path(runner.cwd()) / args[1]).resolve() != script
            or sum((single, soak, active)) != 1 or '--integrated' not in args
            or (not active if seconds is None else seconds not in targets)):
        raise RuntimeError('Unexpected regular runner')
    binary = Path(root.exe()).resolve()
    trials = (Path(runner.cwd()) / args[3]).resolve()
    flags = root.cmdline()[1:]
    expected = not flags
    if active:
        expected = (len(flags) == 1 and re.fullmatch(r'--url=http://127\.0\.0\.1:[0-9]+/regular', flags[0]))
    if (binary.name.lower() != 'chrominimum.exe' or binary.parent.parent != trials
            or not binary.parent.name.startswith('regular-') or not expected):
        raise RuntimeError('Expected a regular launch from the test directory')
    start = root.create_time()
    if seconds is not None:
        return totals(root, start, seconds, breakdown=True, load=active)
    # A single reader lives only for this test. Starting Python at each
    # target can miss the sample window when the machine is busy.
    for target in targets:
        time.sleep(max(0.0, start + target - time.time()))
        if not root.is_running() or not runner.is_running():
            raise RuntimeError('Regular test ended before the last sample')
        print(json.dumps(totals(root, start, target, breakdown=True, load=True)), flush=True)


def role(proc, root):
    if proc.pid == root.pid:
        return 'browser'
    try:
        args = proc.cmdline()
    except psutil.AccessDenied:
        return 'unknown'
    if '--type=renderer' in args:
        return 'extension' if '--extension-process' in args else 'renderer'
    if '--type=gpu-process' in args:
        return 'gpu'
    if '--type=utility' in args:
        return 'utility'
    return 'other'


def totals(root, start, target, breakdown=False, load=False):
    cpu = private = count = 0
    groups = {}
    for proc in [root, *root.children(recursive=True)]:
        try:
            mem = proc.memory_info()
            ticks = proc.cpu_times()
            if breakdown:
                name = role(proc, root)
            if load:
                handles = proc.num_handles()
        except psutil.NoSuchProcess:
            continue
        private += mem.private
        cpu += ticks.system + ticks.user
        count += 1
        if breakdown:
            group = groups.setdefault(name, dict(processes=0, privateBytes=0))
            group['processes'] += 1
            group['privateBytes'] += mem.private
            if load:
                group['handles'] = group.get('handles', 0) + handles
                group['workingSetBytes'] = group.get('workingSetBytes', 0) + mem.rss
                group['liveCpuSeconds'] = round(group.get('liveCpuSeconds', 0)
                                                + ticks.system + ticks.user, 4)
    result = dict(targetSeconds=target, seconds=round(time.time() - start, 3), processes=count,
                  privateBytes=private, liveCpuSeconds=round(cpu, 4))
    if breakdown:
        result['byType'] = groups
    return result


if __name__ == '__main__':
    if sys.argv[1] == '--minute':
        print(json.dumps(minute(int(sys.argv[2]))))
    elif sys.argv[1] == '--regular-load':
        regular(int(sys.argv[2]))
    elif sys.argv[1] == '--regular':
        print(json.dumps(regular(int(sys.argv[2]), int(sys.argv[3]))))
    else:
        print(json.dumps(sample(int(sys.argv[1]))))
