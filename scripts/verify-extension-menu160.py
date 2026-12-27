"""Check the public D078 measurements against the lab pair without a browser."""
import hashlib
import json
from pathlib import Path
from statistics import median

ROOT = Path(__file__).resolve().parents[1]
REPORT = ROOT / 'docs/research/extensions-menu160-results.json'
PATCH = ROOT / 'patches/chromium/cef160/experimental/0039-extension-menu.patch'


def check_menu(menu):
    assert menu['runs'] == 3
    assert menu['ubo']['host'] == '127.0.0.1' and menu['ubo']['visible'] and not menu['ubo']['inTab']
    assert menu['mv3'] == {'view': 'popup', 'mv': 3}
    pins = menu['pins']
    for label, ubo, mv3 in [('fresh', 1, 0), ('unpinned', 0, 0), ('still-unpinned', 0, 0),
                            ('repinned', 1, 0), ('both', 1, 1), ('narrow', 1, 1),
                            ('restored-both', 1, 1), ('only-ubo', 1, 0)]:
        row = pins[label]
        buttons = row['buttons']
        assert len(buttons['extensions']) == 1 and row['addressWidth'] > 150
        assert len(buttons['controls']) == ubo and len(buttons['mv3']) == mv3
        for sizes in buttons.values():
            for size in sizes:
                assert all(abs(s * 96 / row['dpi'] - 32) <= 2 for s in size)
    assert pins['narrow']['window'][0] * 96 / pins['narrow']['dpi'] < 800
    phases = {'before-ip', 'withheld-ip', 'withheld-second-peer', 'restart-ip', 'one-ip',
              'other-peer', 'restricted-peer', 'one-restored-ip', 'other-restored-peer',
              'all-first-ip', 'all-second-peer'}
    for page in menu['pages']:
        phase = page['phase'].removeprefix('toolbar-menu-')
        phases.remove(phase)
        filtered = phase in {'before-ip', 'one-ip', 'one-restored-ip', 'all-first-ip', 'all-second-peer'}
        assert page['received'] == ['allow-data', 'allow.js'] + ([] if filtered else ['deny-data', 'deny.js'])
        assert page['executed'] == (['allow'] if filtered else ['allow', 'deny'])
        assert page['initial'] == page['late'] == filtered != page['gated']
        assert page['target']['display'] == ('none' if filtered else 'block')
        assert page['parsed'] == ({'cmLabKeep': 1} if filtered else {'cmLabKeep': 1, 'cmLabDrop': 2})
    assert not phases
    print(menu['locale'], len(menu['pages']), 'page probes, pins and both popups OK')


def main():
    if not __debug__:
        raise SystemExit('Run Python without -O')
    doc = json.loads(REPORT.read_bytes())
    pair = json.loads((ROOT / 'installer/extensions-lab.json').read_bytes())
    assert doc['build']['pair'] == pair
    assert pair['base'] == json.loads((ROOT / 'installer/seed-baseline-alpha15.json').read_bytes())['files']
    assert set(pair['replace']) == {'chrominimum.dll', 'libcef.dll'}
    assert hashlib.sha256(PATCH.read_bytes().replace(b'\r\n', b'\n')).hexdigest() == doc['build']['patch']
    assert set(doc['installers']) == {'base', 'extensions'}
    for setup in doc['installers'].values():
        assert setup['floor'] and setup['installerBytes'] > 0
        for locale in ('ru', 'en-US'):
            result = setup['locales'][locale]
            assert all(result[key] for key in ('uninstalled', 'defaults_unchanged', 'payload_hashes_checked',
                        'registered_commands', 'owner_application_registration_unchanged', 'user_data_preserved'))
            browser = result['browser']['PDF' if locale == 'ru' else 'HTML']
            assert browser['exit_code'] == 0 and browser['network_sandbox_checked']
    for menu in doc['menu']:
        check_menu(menu)
    assert {row['locale'] for row in doc['menu']} == {'ru', 'en-US'}
    assert doc['toolbar']['runs'] == 4 and not doc['toolbar']['optOutMenu']
    assert len(doc['toolbar']['popup']) == 9 and all(not p['inTab'] for p in doc['toolbar']['popup'])
    for variant in ('base', 'extensions'):
        batches = [b for label, b in doc['startup'].items() if label.startswith(variant + '-')]
        assert len(batches) >= 2
        for batch in batches:
            assert [r['case'] for r in batch] == ['boot-empty-first', 'boot-empty-repeat', 'boot-empty-off']
            assert [r['optIn'] for r in batch] == [True, True, False]
            assert all(3.95 <= r['seconds'] <= 4.25 and r['loopback'] > 0 for r in batch)
        for i in range(3):
            print(variant, batches[0][i]['case'], *[median(b[i][k] for b in batches)
                  for k in ['windowMs', 'loadMs', 'privateBytes', 'cpuSeconds', 'processes']])


if __name__ == '__main__':
    main()
