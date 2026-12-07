"""GUI Vite running: python verify-plugin-list.py http://127.0.0.1:1435 [msedge|chrome].

Uses real PluginsSection, SandboxedPanelsPanel, PluginPanelFrame and usePluginList.
Only the clients are deferred fixtures; no desktop, backend or real plugin data is used.
"""
import sys

from playwright.sync_api import expect, sync_playwright


BASE = sys.argv[1].rstrip('/')


def requests(page):
    return page.evaluate('() => window.pluginFixture.requests()')


def flush(page):
    page.evaluate('() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')


def resolve(page, request_id, label, revision=1):
    page.evaluate('([id, label, revision]) => window.pluginFixture.resolve(id, label, revision)',
                  [request_id, label, revision])


def reject(page, request_id, message, status=501):
    page.evaluate('([id, message, status]) => window.pluginFixture.reject(id, message, status)',
                  [request_id, message, status])


def current_list(page, label):
    expect(page.locator('#settings [data-plugin-id]')).to_contain_text(label)
    expect(page.locator('#dock').get_by_role('combobox')).to_contain_text(label + ' · Board')


def open_fixture(page):
    page.goto(BASE + '/test/browser/plugin-list-lifecycle.html', timeout=180_000)
    page.wait_for_function('() => window.pluginFixture?.ready && window.pluginFixture.requests().length === 2')
    for pending in requests(page):
        resolve(page, pending['id'], 'Original', 10)
    current_list(page, 'Original')
    page.wait_for_function('() => window.pluginFixture.requests().length === 4')


def switch_context(page, change):
    if change == 'round trip':
        set_context(page, 0, '/b')
    return set_context(page, 1 if change == 'client' else 0, '/b' if change == 'workdir' else '/a',
                       change != 'disabled')


def set_context(page, client, workdir, enabled=True):
    before = len(requests(page))
    page.evaluate('([client, workdir, enabled]) => window.pluginFixture.setContext(client, workdir, enabled)',
                  [client, workdir, enabled])
    if enabled:
        page.wait_for_function('(before) => window.pluginFixture.requests().length >= before + 2', arg=before)
    flush(page)
    return [item for item in requests(page) if item['id'] >= before and item['since'] is None]


def begin_refresh(page, surface):
    if surface == 'settings':
        row = page.locator('#settings [data-plugin-id] button[aria-expanded]')
        row.focus()
        row.press('Enter')
        expect(row).to_have_attribute('aria-expanded', 'true')
    else:
        selector = page.locator('#dock').get_by_role('combobox')
        selector.focus()
        selector.press('Space')
        expect(page.get_by_role('option')).to_contain_text('Original · Board')
        selector.press('Escape')
        expect(selector).to_be_focused()
    retry = page.locator(f'#{surface} [data-plugin-panel-error]').get_by_role('button', name='Reload', exact=True)
    before = len(requests(page))
    retry.focus()
    retry.press('Enter')
    page.wait_for_function('(before) => window.pluginFixture.requests().length === before + 1', arg=before)
    return requests(page)[-1]


def stale_refresh(page, surface, change, outcome):
    open_fixture(page)
    pending = begin_refresh(page, surface)
    assert pending['hasSignal'], 'manual refresh must be cancellable'
    incoming = switch_context(page, change)
    assert requests(page)[pending['id']]['aborted'], 'old refresh must be cancelled on context change'
    for initial in incoming:
        resolve(page, initial['id'], 'Current', 2)
    if change != 'disabled':
        current_list(page, 'Current')
    if outcome == 'success':
        resolve(page, pending['id'], 'Obsolete', 999)
    else:
        reject(page, pending['id'], 'obsolete refresh failure')
    flush(page)
    if change == 'disabled':
        expect(page.locator('#settings [data-plugin-id]')).to_have_count(0)
        expect(page.locator('#dock [data-sandboxed-panels="empty"]')).to_be_visible()
    else:
        current_list(page, 'Current')
    expect(page.get_by_text('Obsolete', exact=True)).to_have_count(0)
    expect(page.get_by_text('obsolete refresh failure', exact=True)).to_have_count(0)


def stale_error(page, surface, outcome):
    open_fixture(page)
    pending = begin_refresh(page, surface)
    incoming = switch_context(page, 'workdir')
    for initial in incoming:
        reject(page, initial['id'], 'current context failure')
    expect(page.locator('#settings').get_by_role('alert')).to_have_text('current context failure')
    if outcome == 'success':
        resolve(page, pending['id'], 'Obsolete', 999)
    else:
        reject(page, pending['id'], 'obsolete refresh failure')
    flush(page)
    expect(page.locator('#settings').get_by_role('alert')).to_have_text('current context failure')
    expect(page.locator('#settings [data-plugin-id]')).to_have_count(0)
    expect(page.locator('#dock [data-sandboxed-panels="empty"]')).to_be_visible()


def begin_mutation(page, method):
    if method == 'reload':
        action = page.locator('#settings .settings-section-actions').get_by_role('button', name='Reload', exact=True)
    else:
        action = page.locator('#settings').get_by_role('switch', name='Disable')
    before = len(requests(page))
    action.focus()
    action.press('Space')
    page.wait_for_function('(before) => window.pluginFixture.requests().length === before + 1', arg=before)
    pending = requests(page)[-1]
    assert pending['method'] == method
    return pending


def stale_adopt(page, method, change, current_error=False):
    open_fixture(page)
    pending = begin_mutation(page, method)
    incoming = switch_context(page, change)
    for initial in incoming:
        if current_error:
            reject(page, initial['id'], 'current context failure')
        else:
            resolve(page, initial['id'], 'Current', 2)
    if current_error:
        expect(page.locator('#settings').get_by_role('alert')).to_have_text('current context failure')
    else:
        current_list(page, 'Current')
    resolve(page, pending['id'], 'Obsolete mutation', 999)
    flush(page)
    if current_error:
        expect(page.locator('#settings').get_by_role('alert')).to_have_text('current context failure')
        expect(page.locator('#settings [data-plugin-id]')).to_have_count(0)
    else:
        current_list(page, 'Current')
    expect(page.locator('#settings').get_by_role('button', name='Reload', exact=True)).to_be_enabled()


def live_updates(page):
    open_fixture(page)
    pending = begin_mutation(page, 'reload')
    resolve(page, pending['id'], 'Live mutation', 1)
    expect(page.locator('#settings [data-plugin-id]')).to_contain_text('Live mutation')
    for poll in requests(page):
        if poll['method'] == 'list' and poll['since'] is not None and not poll['settled']:
            resolve(page, poll['id'], 'Backend restarted', 0)
    current_list(page, 'Backend restarted')


def sleep_cleanup(page):
    page.clock.install()
    try:
        open_fixture(page)
        for _ in range(20):
            polls = [item for item in requests(page) if not item['settled'] and item['since'] is not None]
            assert len(polls) == 2
            for poll in polls:
                resolve(page, poll['id'], 'Original', 10)
            page.wait_for_function('() => window.pluginFixture.requests().slice(-2).every(r => r.listeners === 1)')
            before = len(requests(page))
            page.clock.run_for(3000)
            page.wait_for_function('(before) => window.pluginFixture.requests().length === before + 2', arg=before)
            assert all(item['listeners'] == 0 for item in requests(page)), 'timeout leaked an abort listener'
        for poll in requests(page)[-2:]:
            reject(page, poll['id'], 'retry', 503)
        page.wait_for_function('() => window.pluginFixture.requests().slice(-2).every(r => r.listeners === 1)')
        before = len(requests(page))
        page.evaluate('() => window.pluginFixture.unmount()')
        assert all(item['listeners'] == 0 for item in requests(page)), 'abort leaked a sleep listener'
        page.clock.run_for(3000)
        assert len(requests(page)) == before, 'unmounted retry woke up'
    finally:
        page.clock.resume()


def verify(browser):
    passed = 0

    def run(label, test_case, viewport=None):
        nonlocal passed
        page = browser.new_page(viewport=viewport or {'width': 1280, 'height': 900})
        page.set_default_timeout(20_000)
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.on('console', lambda message: errors.append(message.text) if message.type == 'error' else None)
        try:
            test_case(page)
            assert not errors, errors
            passed += 1
            print('PASS:', label, flush=True)
        finally:
            page.close()

    for surface in ['settings', 'dock']:
        for change in ['client', 'workdir', 'round trip', 'disabled']:
            for outcome in ['success', 'failure']:
                run(f'{surface}: refresh {outcome} after {change}',
                    lambda page, s=surface, c=change, o=outcome: stale_refresh(page, s, c, o))
        for outcome in ['success', 'failure']:
            run(f'{surface}: obsolete refresh {outcome} preserves current error',
                lambda page, s=surface, o=outcome: stale_error(page, s, o))
    for method in ['reload', 'toggle']:
        for change in ['client', 'workdir', 'round trip']:
            run(f'settings: {method} adopt after {change}',
                lambda page, m=method, c=change: stale_adopt(page, m, c))
        run(f'settings: obsolete {method} adopt preserves current error',
            lambda page, m=method: stale_adopt(page, m, 'workdir', True))
    run('live mutations and backend revision reset', live_updates)
    run('20 sleep timeouts and unmount listener cleanup', sleep_cleanup)
    run('narrow viewport keyboard settings and dock refresh',
        lambda page: stale_refresh(page, 'settings', 'workdir', 'success'),
        {'width': 390, 'height': 844})
    print(f'PASS: {passed} plugin lifecycle browser cases (Edge/Chromium {browser.version})')


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel=sys.argv[2] if len(sys.argv) > 2 else 'msedge')
        try:
            verify(browser)
        finally:
            browser.close()
