"""Recheck the published extension write and load measurements offline."""
import csv
import json
from pathlib import Path
from statistics import median

REPORT = Path(__file__).resolve().parents[1] / 'docs/research'


def check(value, label):
    if not value:
        raise ValueError(f'Unexpected observation: {label}')


def csv_groups(name):
    groups = {}
    with (REPORT / name).open(encoding='utf-8', newline='') as file:
        rows = csv.reader(file)
        check(next(rows)[0] == 'test', name)
        for tag, *fields in rows:
            groups.setdefault(tag, []).append(list(map(float, fields)))
    return groups


def timings(values):
    ordered = sorted(values)
    n = len(ordered)
    return ordered[(n - 1) // 2], ordered[(95 * n - 1) // 100], ordered[-1]


def continuous(runs):
    groups = csv_groups('extension-load160.csv')
    check(set(groups) == {'hourAb', 'hour13', 'hour19', 'longA', 'long19'}, 'load trials')
    for tag, rows in groups.items():
        data = runs[tag]
        duration = 14400 if tag.startswith('long') else 3600
        check(len(rows) == data['rounds'] == duration and data['pages'] == duration // 30, tag)
        check(data['seconds'] >= duration and data['exits'] == [0] * 4, tag)
        prefs = data['preferences']
        check(prefs['versions'] == ['1.78.2', '5.5.1'] and prefs['userScripts'], tag)
        check(not prefs['developerMode'] and bool(prefs.get('localHashes')) == (tag not in ('hourAb', 'longA')), tag)
        elapsed = -1
        for i, (n, site, when, latency_ms, *counts) in enumerate(rows):
            check(n == i and site == i // 30 % 2 and when > elapsed and 0 <= latency_ms < 20000, (tag, i))
            expected = 1 - site
            check(counts == [4, 4 * expected] * 3 + [1, expected, expected], (tag, i, counts))
            elapsed = when
        check(data['allowed'] == sum(r[4] + r[5] for r in rows) == 6 * duration, tag)
        check(data['blocked'] == len(rows) * 8 - data['allowed'] == 2 * duration, tag)
        check(timings(r[3] for r in rows) == (data['p50'], data['p95'], data['maximum']), tag)
        samples = data['samples']
        check([s['targetSeconds'] for s in samples] == [15, 30, *range(60, duration + 1, 60)], tag)
        for s in samples:
            roles = s['byType']
            check(abs(s['seconds'] - s['targetSeconds']) < 1, tag)
            check(roles['browser']['processes'] == 1 and roles['extension']['processes'] >= 1, tag)
            for key in ('processes', 'privateBytes'):
                check(s[key] == sum(v[key] for v in roles.values()), (tag, key))
        for role in ('all', 'browser', 'extension', 'gpu'):
            readings = [(s if role == 'all' else s['byType'][role])['privateBytes'] for s in samples]
            stats = [readings[0], max(readings), median(readings[11:21]), median(readings[-10:]), readings[-1]]
            check(data['privateMiB'][role] == [round(v / 1048576, 2) for v in stats], (tag, role))
        browser = [s['byType']['browser'] for s in samples]
        check(data['browserHandles'] == [browser[0]['handles'], browser[-1]['handles']], tag)
        cpu = browser[-1]['liveCpuSeconds'] - browser[0]['liveCpuSeconds']
        pct = cpu * 100 / (samples[-1]['seconds'] - samples[0]['seconds'])
        check(data['browserCpuPctOneCore'] == round(pct, 3), tag)
        print(tag, 'p50/p95/max (ms)', timings(r[3] for r in rows), 'private MiB', data['privateMiB']['all'])


def permission_cycles(attempts):
    groups = csv_groups('extension-cycles160.csv')
    for tag in ('cycles13', 'cycles19b'):
        trial = attempts[tag]
        rows = groups[tag]
        check(trial['passed'] and len(rows) == 842 and len(trial['cycles']) == 2, tag)
        for i, (batch, n, enabled, ms, withheld, first, second) in enumerate(rows):
            check(batch == i // 421 + 1 and n == i % 421 + 1, (tag, i))
            check(enabled == i % 2 and withheld == 1 - enabled and ms >= 0, (tag, i))
            check(first == second == 4 - enabled * 2, (tag, i, 'requests'))
        for i, row in enumerate(trial['cycles']):
            check(row['count'] == 421 and row['seconds'] >= 421 and row['initial'] == (i == 0), tag)
            ms = [r[3] for r in rows[i * 421:(i + 1) * 421]]
            check(timings(ms) == (row['median'], row['p95'], row['max']), tag)
        check(sum(r[5] + r[6] for r in rows) == 5052, tag)
        print(tag, 'p50/p95/max (ms)', timings(r[3] for r in rows))


def userscripts(attempts):
    for tag in ('script13', 'script19'):
        trial = attempts[tag]
        check(trial['exits'] == 6 and trial['interrupted'] == 0 and trial['loadRequests'] == 1200, tag)
        check(trial['postStoreUpdates'] == [0] * 5, tag)
        # Both runs completed the workload. Only the r19 toolbar passed after re-enabling.
        panel = trial['panel']
        if tag == 'script13':
            check(not trial['passed'] and panel['widths']['panel-enabled'] == 840, tag)
        else:
            check(trial['passed'] and panel['states'] == 7 and panel['removed'], tag)
            check(panel['widths']['panel-enabled'] == 804 and panel['widths']['panel-disabled'] == 840, tag)
        check(trial['store'] and all(s['location'] == 'FROM_STORE' and s['version'] == '5.5.1'
                                     for s in trial['store']), tag)
        readings = [None, None, '1']
        check(len(trial['scriptLoad']) == 4, tag)
        for i, batch in enumerate(trial['scriptLoad']):
            check(batch['first'] == 2 + i * 300 and batch['last'] == 301 + i * 300, tag)
            check(batch['seconds'] >= 300 and batch['pauseMs'] >= 45000 and len(batch['ms']) == 300, tag)
            readings.extend(str(v) for v in range(batch['first'], batch['last'] + 1))
            readings.extend([None, None])
        check(trial['scriptChecks'] == [*readings, '1202', None], tag)
        print(tag, 'p50/p95/max (ms)', timings(ms for b in trial['scriptLoad'] for ms in b['ms']))


def workers(attempts):
    phases = ['before', 'stopped', 'resumed', 'again', 'disabled', 'enabled']
    for tag in ('workers13plus', 'workers17', 'workers19'):
        result = attempts[tag]['crash']
        check(result['documents'] == 0 and result['windows'] == 2, tag)
        for label in ('live', 'worker', 'shared', 'service', 'fresh', 'freshShared', 'freshService'):
            for key in (label, 'peer' if label == 'live' else 'peer' + label[0].upper() + label[1:]):
                for phase in phases:
                    entry = result[key][phase]
                    stopped = phase in ('stopped', 'again')
                    hold = stopped and (tag != 'workers13plus' or label == 'live')
                    allowed = 2 if label == 'live' else 1
                    if not label.startswith('fresh') and (phase == 'disabled' or stopped):
                        allowed *= 2
                    count = 0 if hold else allowed
                    if label.startswith('fresh'):
                        check(entry['started'] is bool(count), (tag, key, phase))
                    else:
                        check(entry['loaded'] == entry['received'], (tag, key, phase))
                    check(len(entry['received']) == count, (tag, key, phase))


def writes(attempts):
    masks = {'site': 1, 'hosts': 1, 'menu': 1, 'menu-reload': 1, 'menu-next': 1, 'persistent': 1,
             'private': 12, 'disable': 16, 'api-disable': 16, 'toggle': 16, 'scripts': 34,
             'grant': 0, 'add-site': 0, 'api-enable': 0, 'both': 0, 'menu-both': 0,
             'update': 0, 'update-close': 0, 'install': 0, 'store': 0}
    for name, mask in masks.items():
        tag = name + '19' + {'both': 'b', 'private': 'b', 'install': 'c', 'api-enable': 'c'}.get(name, '')
        trial = attempts[tag]
        row = trial['writeFault']
        check(trial['passed'] and row['kind'] == name and row['unchanged'], tag)
        check(row['disk'] == row['before'] and row['backup'] == mask, tag)
        check(trial['runs'] == trial['exits'] + trial['interrupted'], tag)
        if name in ('install', 'update', 'update-close', 'store'):
            check(row['status'] == 'error' and (row.get('warned') or row.get('visible')), tag)
            if name.startswith('update'):
                check(row['disk']['version'] == row['live']['version'] == '1.78.0', tag)
            else:
                check(row['disk'] is None, tag)
            continue
        check(trial['interrupted'] == (2 if name == 'persistent' else 1), tag)
        check(row['warning'] == ('restricted' if mask else 'failed'), tag)
        if 'accepted' in row:
            check(not row['accepted'] and row['replyMs'] > 0, tag)
        if name.startswith('menu'):
            check(row['reloaded'] == (name == 'menu-reload'), tag)
        if name in ('site', 'hosts', 'grant', 'add-site', 'menu', 'menu-next', 'menu-reload'):
            check(trial['restart']['hosts'] == 'ON_CLICK', tag)
        if name in ('both', 'menu-both'):
            check(trial['restart']['hosts'] == 'ON_ALL_SITES', tag)
        if name in ('toggle', 'api-disable', 'disable', 'api-enable'):
            check(trial['restart']['state'] == 'DISABLED', tag)
        if name == 'scripts':
            check(not trial['restart']['scripts'] and trial['scriptChecks'][-3:] == [None, '3', None], tag)
        if name == 'persistent':
            check(trial['second']['backup'] == 13 and trial['lockedRestarts'] == 2, tag)
            for state in ('restart', 'retry'):
                saved = trial[state]
                check(not saved['files'] and not saved['incognito'] and saved['hosts'] == 'ON_CLICK', tag)
    print(len(masks), 'write failure scenarios')


def interruptions(attempts):
    for version in ('13', '19'):
        for mode in ('after', 'direct', 'wait', 'tabs', 'tabs-wait'):
            retained = 0
            for suffix in ('', 'b', 'c', 'd'):
                tag = f'probe{mode}{version}{suffix}'
                trial = attempts[tag]
                probe = trial['storageProbe']
                check(probe['mode'] == mode and trial['interrupted'] == 1 and trial['exits'] == 2, tag)
                check(not trial['scriptAfterCrash']['allowed'] and trial['scriptAfterCrash']['confirmed'], tag)
                checks = trial['scriptChecks']
                check(checks[:5] == [None, None, '1', '2', None], tag)
                after = probe['after']
                check(int(checks[5]) == after['first'] + 1, tag)
                if mode == 'after':
                    check('before' not in probe and after['control'] is None, tag)
                else:
                    before = probe['before']
                    check(before['control'] == after['control'] == 2, tag)
                    check(1 <= before['first'] <= before['last'] <= after['first'] <= 2, tag)
                    if mode.endswith('wait'):
                        check(before['last'] == 2, tag)
                check(trial['passed'] == (after['first'] == 2), tag)
                retained += trial['passed']
            print('r' + version, mode, 'counter retained', retained, '/4')


def site_switches(attempts):
    failures = {'site-allowed-modifiers', 'site-allowed-held-modifiers',
                'from-trusted-modifiers', 'from-trusted-held-modifiers'}
    control = attempts['trustAa']['trust']['policies']
    for version in ('A', '13', '19'):
        for name, count, switches in (('switch', 32, 64), ('cross', 24, 96)):
            tag = name + version
            trial = attempts[tag]
            data = trial['trust']
            check(data['switches'] == switches and len(data['pages']) == count * 3, tag)
            check(trial['exits'] == 3 and trial['passed'] == (name == 'switch'), tag)
            check(not any(data['lifecycle'][k] for k in ('timeouts', 'infoTimeouts', 'parserTimeouts')), tag)
            for i, (phase, hits, initial, late, gated, retained, display) in enumerate(data['pages']):
                protected = i % 3 != 0
                check(hits == (2 if protected else 4) and initial == late == protected, (tag, phase))
                check(gated == retained == (not protected) and (display == 'none') == protected, (tag, phase))
            if name == 'cross':
                check(len(data['policies']) == 240 and len(trial['failedChecks']) == 96, tag)
                for i in range(count):
                    prefix = 'switch-a' + chr(97 + i) + '-'
                    check(data['policies'][i * 10:i * 10 + 10] ==
                          [[prefix + phase, *row] for phase, *row in control], (tag, prefix))
                    check({s.removeprefix(prefix) for s in trial['failedChecks'] if s.startswith(prefix)}
                          == failures, (tag, prefix))
    # Match the first navigation, its repeat and both held responses against
    # alpha.18. The four CSP mismatches are negative controls, not passes.
    check(len(control) == 10, 'trustAa')
    for phase, csp, pixel, query in control:
        expected = not phase.startswith('site-allowed')
        mismatch = phase + '-modifiers' in failures
        check(csp == (expected != mismatch) and pixel != csp and query, ('trustAa', phase))
    for version, suffixes in (('A', 'abdefgh'), ('13', 'ab'), ('19', ['', *'bcdefgh'])):
        for suffix in suffixes:
            tag = 'trust' + version + suffix
            trial = attempts[tag]
            data = trial['trust']
            missing = tag == 'trust19'
            expected = failures | ({'site-restored'} if missing else set())
            check(trial['exits'] == 3 and not trial['passed'] and data['switches'] == 4, tag)
            check(len(trial['failedChecks']) == len(expected) and set(trial['failedChecks']) == expected, tag)
            check(data['policies'] == control and data['lifecycle']['acks'] == 25, tag)
            check(not any(data['lifecycle'][k] for k in ('timeouts', 'infoTimeouts', 'parserTimeouts')), tag)
            check(data['pages'] == [
                ['site-allowed', 4, False, False, True, True, 'block'],
                ['site-restored', 2, not missing, not missing, missing, missing, 'none'],
                ['both-restored', 2, True, True, False, False, 'none'],
            ], tag)


def regressions(report):
    trials = report['attempts']
    cases = ('tm core storeTm files missing legacy reject folder manage panel storeSession grantLocal '
             'gone altered legacyLost legacyStall live choice storeCrash storeDirect storeBoth storeConfirmed')
    for name in cases.split():
        suffix = 'b' if name in ('storeSession', 'altered', 'storeBoth') else ''
        tag = f'{name}R19{suffix}'
        check(trials[tag]['passed'], tag)
    for name in ('access', 'menu', 'contains', 'event'):
        check(trials['coreR19'][name + 'AfterInterruption'] == 'ON_CLICK', name)
    check(trials['coreR19']['update']['version'] == '1.78.2', 'registered update')
    check(trials['filesR19']['update']['version'] == '1.78.0', 'unregistered update')
    for name, passed in (('storeBoth', 4), ('storeConfirmed', 5)):
        group = [trials[f'{name}R19{s}'] for s in ('', 'b', 'c', 'd', 'e', 'f')]
        check(sum(t['passed'] for t in group) == passed, name)
        for t in group:
            check(not t['scriptAfterCrash']['allowed'] and t['scriptChecks'][4] is None, name)
            check(t['scriptChecks'][5] == ('3' if t['passed'] else '2'), name)
    runs = report['migration']
    check([s['migration'] for s in runs] == ['alpha.18', 'recovery', 'recovery'], 'mixed profile')
    prefs = runs[0]['preferences']
    check(prefs['versions'] == ['1.78.2', '5.5.1'] and prefs['userScripts'] and not prefs['localHashes'], 'profile')
    check(all(s['preferences'] == prefs and s['exit'] == 0 for s in runs), 'profile restarts')


if __name__ == '__main__':
    report = json.loads((REPORT / 'extension-writes160.json').read_bytes())
    writes(report['attempts'])
    workers(report['attempts'])
    continuous(report['continuous'])
    permission_cycles(report['attempts'])
    userscripts(report['attempts'])
    interruptions(report['attempts'])
    site_switches(report['attempts'])
    regressions(report)
