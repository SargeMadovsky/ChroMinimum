"""Optional snapshot of an isolated CM smoke test. Requires benchmark psutil."""
import json
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / '.local/benchmark-python'))
import psutil


def sample(pid):
    root = psutil.Process(pid)
    if root.name().lower() != 'chrominimum.exe' or '--smoke-test' not in root.cmdline():
        raise RuntimeError('Expected a CM smoke process')
    start = root.create_time()
    time.sleep(max(0.0, start + 3.0 - time.time()))
    cpu = private = count = 0
    for proc in [root, *root.children(recursive=True)]:
        try:
            mem = proc.memory_info()
            ticks = proc.cpu_times()
        except psutil.NoSuchProcess:
            continue
        private += mem.private
        cpu += ticks.system + ticks.user
        count += 1
    return dict(seconds=round(time.time() - start, 3), processes=count,
                privateBytes=private, liveCpuSeconds=round(cpu, 4))


if __name__ == '__main__':
    print(json.dumps(sample(int(sys.argv[1]))))
