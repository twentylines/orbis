"""Balance the remaining host suites by size after isolating fresh installs."""
import sys
import unittest
from pathlib import Path


def partition(root):
    fresh = root / 'test_orbis_fresh_namespace.py'
    groups = [[fresh], [], [], [], [], []]
    sizes = [0] * len(groups)
    for path in sorted(root.glob('test_*.py'), key=lambda p: (-p.stat().st_size, p.name)):
        if path != fresh:
            index = min(range(1, len(groups)), key=sizes.__getitem__)
            groups[index].append(path)
            sizes[index] += path.stat().st_size
    return groups


if __name__ == '__main__':
    root = Path('scripts').resolve()
    sys.path.insert(0, str(root))
    paths = partition(root)[int(sys.argv[1].removeprefix('host-')) - 1]
    suite = unittest.defaultTestLoader.loadTestsFromNames(sorted(p.stem for p in paths))
    if not suite.countTestCases() or not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)
