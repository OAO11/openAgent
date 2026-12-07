"""With GUI Vite running: python verify-file-tree.py http://127.0.0.1:1420 [msedge|chrome]"""
import sys

from playwright.sync_api import expect, sync_playwright


def verify(page):
    page.set_default_timeout(20_000)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(sys.argv[1] + '/test/browser/file-tree-virtualization.html', timeout=180_000)
    tree = page.get_by_role('tree')
    root = tree.get_by_title('/fixture', exact=True)
    branch = tree.get_by_title('branch', exact=True)
    first = tree.get_by_title('branch/0000.txt', exact=True)
    tail = tree.get_by_title('tail.txt', exact=True)
    target = tree.get_by_title('branch/0750.txt', exact=True)
    branch.click()
    expect(first).to_be_visible()
    expect(branch).to_be_focused()
    assert tree.locator('[role=treeitem]').count() < 50
    branch.press('Space')
    expect(first).to_have_count(0)
    expect(branch).to_be_focused()
    expect(branch).to_have_attribute('aria-expanded', 'false')
    branch.press('Enter')
    expect(first).to_be_visible()
    tree.evaluate('el => el.scrollTop = el.scrollHeight')
    expect(tail).to_be_in_viewport()
    tree.evaluate('el => el.scrollTop = 0')
    expect(first).to_be_in_viewport()

    # Search reveals a previously unmounted row through the real scrollToIndex.
    page.get_by_role('textbox').fill('0750')
    result = page.get_by_role('button', name='branch/0750.txt')
    result.click()
    expect(target).to_be_in_viewport()
    expect(target).to_have_attribute('aria-selected', 'true')
    expect(result).to_be_focused()
    target.focus()
    target.press('Enter')
    expect(page.locator('#opened')).to_have_text('branch/0750.txt')

    # Measured (wrapped) notice, then back to fixed-only with the same focused root.
    tree.evaluate('el => el.scrollTop = 0')
    branch.click()
    tree.get_by_title('broken', exact=True).click()
    notice = tree.get_by_text('Wrapped error', exact=False)
    expect(notice).to_be_visible()
    page.wait_for_function("""() => {
      const notice = document.querySelector('[role=tree] .break-all');
      const tail = document.querySelector('[role=treeitem][title="tail.txt"]');
      if (!notice || !tail) return false;
      const rect = notice.getBoundingClientRect();
      return rect.height > 28 && Math.abs(rect.bottom - tail.getBoundingClientRect().top) < 1;
    }""")
    root.press('Enter')
    expect(tree.get_by_role('treeitem')).to_have_count(1)
    expect(root).to_be_focused()
    root.press('Space')
    expect(notice).to_be_visible()
    expect(root).to_be_focused()
    assert not errors, errors


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel=sys.argv[2] if len(sys.argv) > 2 else None)
        try:
            verify(browser.new_page())
            print(f'PASS: file tree interaction, focus, reveal and wrapped layout ({browser.version})')
        finally:
            browser.close()
