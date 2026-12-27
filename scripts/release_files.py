"""Local files that must stay out of portable and core archives."""

LOCAL_NAMES = {
    'local-protection',
    'shell-settings', 'shell-settings.tmp', 'last-session', 'last-session.tmp',
    'window-size', 'window-size.tmp', 'netlog.json', 'startup-trace.json',
    'core-running.lock', 'core-update.lock', 'core-health', 'core-last-check',
    'core-last-check.new', 'core-state.json', 'core-state.new', 'component-state.json',
    'component-state.new',
}


def is_local_state(name):
    name = name.lower()
    return name in LOCAL_NAMES or name.startswith('profile') or name.endswith(('.log', '.pdb', '.lib'))


def ignore_runtime_files(_directory, names):
    return [name for name in names if is_local_state(name)]
