import { test, expect } from '@playwright/test';
import { loginMuiFixture } from './mui-local-fixtures';

const modules = ['仪表板', '雷达治理', '研究库', '主题提议', '用户分享', '评论提名', '模型选择', 'LLM 用量', '成员'];

test.describe('MUI Admin module navigation (isolated fixture database)', () => {
  test.beforeEach(async ({ page }) => {
    await loginMuiFixture(page.request, 'admin');
    // Module switching only reads data; do not allow governance mutations here.
    await page.route('**/api/**', route => ['GET', 'HEAD'].includes(route.request().method())
      ? route.continue() : route.abort('blockedbyclient'));
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/admin');
    await expect(page.getByRole('heading', { name: 'Admin 控制台', exact: true })).toBeVisible();
  });

  test('every module switches by click and keeps its icon beside its label', async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const list = page.getByRole('tablist', { name: 'Admin 模块' });
    await expect(list.getByRole('tab', { selected: true })).toHaveText('仪表板');

    for (const label of modules) {
      const tab = list.getByRole('tab', { name: label, exact: true });
      await tab.click();
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      await expect(list.getByRole('tab', { selected: true })).toHaveCount(1);
      await expect(tab).toHaveAttribute('tabindex', '0');
      await expect(page.getByRole('tabpanel', { name: label, exact: true })).toBeVisible();
      await expect(tab).toHaveCSS('flex-direction', 'row');
      await expect(tab).toHaveCSS('align-items', 'center');
    }

    await list.getByRole('tab', { name: '仪表板', exact: true }).click();
    await page.screenshot({ path: testInfo.outputPath('admin-tabs.png'), fullPage: true });
    expect(errors).toEqual([]);
  });

  test('arrow keys move focus and Enter/Space select the focused module', async ({ page }) => {
    const list = page.getByRole('tablist', { name: 'Admin 模块' });
    const dashboard = list.getByRole('tab', { name: '仪表板', exact: true });
    const radar = list.getByRole('tab', { name: '雷达治理', exact: true });
    const users = list.getByRole('tab', { name: '成员', exact: true });
    await dashboard.focus();
    await page.keyboard.press('ArrowRight');
    await expect(radar).toBeFocused();
    await expect(dashboard).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');
    await expect(radar).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tabpanel', { name: '雷达治理', exact: true })).toBeVisible();
    await page.keyboard.press('End');
    await expect(users).toBeFocused();
    await page.keyboard.press('Space');
    await expect(users).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tabpanel', { name: '成员', exact: true })).toBeVisible();
    await page.keyboard.press('Home');
    await expect(dashboard).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dashboard).toHaveAttribute('aria-selected', 'true');
  });

  test('narrow screens keep scrollable tabs without a module selection dropdown', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const list = page.getByRole('tablist', { name: 'Admin 模块' });
    await expect(list).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Admin 模块', exact: true })).toHaveCount(0);
    expect((await list.boundingBox())!.width).toBeLessThanOrEqual(390);
    for (const label of modules) {
      const tab = list.getByRole('tab', { name: label, exact: true });
      await tab.click();
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByRole('tabpanel', { name: label, exact: true })).toBeVisible();
      await expect(tab).toHaveCSS('flex-direction', 'row');
    }
    const members = page.getByRole('region', { name: '成员列表', exact: true });
    await expect(members).toBeVisible();
    expect(await members.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
    await members.focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => members.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
    await members.evaluate(element => { element.scrollLeft = element.scrollWidth; });
    const action = members.locator('tbody tr').first().getByRole('button', { name: '禁用', exact: true });
    const viewport = (await members.boundingBox())!;
    const button = (await action.boundingBox())!;
    expect(button.x).toBeGreaterThanOrEqual(viewport.x);
    expect(button.x + button.width).toBeLessThanOrEqual(viewport.x + viewport.width);
    await page.screenshot({ path: testInfo.outputPath('admin-tabs-mobile.png'), fullPage: true });
  });
});


test.describe('Admin model routing form', () => {
  test('saves explicit free model and disabled fallback, reports conflicts and fits mobile', async ({ page }, testInfo) => {
    await loginMuiFixture(page.request, 'admin');
    let state = {
      revision: 0, routes: {} as Record<string, string | null>, editable: true, updatedAt: null, updatedBy: null,
      effective: { utility: 'minimax:MiniMax-M3.1-Flash', research: 'minimax:MiniMax-M3.1-Flash', translation: 'minimax:MiniMax-M3.1-Flash', fallback: 'deepseek:deepseek-v4-flash' as string | null },
      defaults: { utility: 'minimax:MiniMax-M3.1-Flash', research: 'minimax:MiniMax-M3.1-Flash', translation: 'minimax:MiniMax-M3.1-Flash', fallback: 'deepseek:deepseek-v4-flash' },
      providers: [
        { id: 'minimax', lightConfigured: true, heavyConfigured: true, models: ['minimax:MiniMax-M3.1-Flash'], credentialEnv: 'MINIMAX_API_KEY' },
        { id: 'openrouter', lightConfigured: true, heavyConfigured: true, models: ['openrouter:openrouter/free'], credentialEnv: 'OPENROUTER_API_KEY' },
      ],
    };
    const writes: unknown[] = [];
    let conflict = false;
    await page.route('**/api/admin/models', async route => {
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON() as { revision: number; routes: Record<string, string | null> };
        writes.push(body);
        if (conflict) return route.fulfill({ status: 409, json: { message: '模型配置已被其他管理员修改，请刷新后重试' } });
        state = { ...state, revision: state.revision + 1, routes: body.routes,
          effective: { ...state.effective, ...body.routes } };
      }
      await route.fulfill({ json: state });
    });
    await page.goto('/admin');
    await page.getByRole('tab', { name: '模型选择', exact: true }).click();
    await expect(page.getByRole('heading', { name: '模型选择', exact: true })).toBeVisible();
    const utility = page.getByRole('combobox', { name: '日常任务模型', exact: true });
    await expect(utility).toHaveValue('MiniMax-M3.1-Flash');
    expect(writes).toEqual([]);
    await page.getByRole('combobox', { name: '日常任务服务商', exact: true }).click();
    await page.getByRole('option', { name: /OpenRouter/ }).click();
    await expect(page.getByRole('button', { name: '保存模型选择', exact: true })).toBeDisabled();
    await utility.click();
    await page.getByRole('option', { name: 'openrouter/free', exact: true }).click();
    await page.getByRole('button', { name: '关闭备用模型', exact: true }).click();
    await page.getByRole('button', { name: '保存模型选择', exact: true }).click();
    await expect(page.getByText('已保存，后续模型请求将使用新配置。')).toBeVisible();
    expect(writes).toEqual([{ revision: 0, routes: { utility: 'openrouter:openrouter/free', fallback: null } }]);
    await page.reload();
    await page.getByRole('tab', { name: '模型选择', exact: true }).click();
    await expect(utility).toHaveValue('openrouter/free');
    conflict = true;
    const research = page.getByRole('region', { name: '深度研究模型配置' });
    await research.getByText('手动指定模型 ID', { exact: true }).click();
    await research.getByRole('textbox', { name: '深度研究模型 ID', exact: true }).fill('another-model');
    await page.getByRole('button', { name: '保存模型选择', exact: true }).click();
    await expect(page.getByText(/模型配置已被其他管理员修改/)).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(utility).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('admin-model-routing-mobile.png'), fullPage: true });
  });
});
