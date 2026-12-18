/**
 * Configure a custom OpenAI-compatible provider through the settings view.
 * Accepts both the OnboardingView and the Study/Settings top-chrome paths.
 */
export async function configureCustomProvider(panel, { url, model, key = '' }) {
  await panel.locator('main.r-shell[data-reader-hydrated="true"]').waitFor({ state: 'attached', timeout: 10_000 });
  const settingsBtn = panel.locator('[data-testid="topchrome-settings-btn"]');
  if (await settingsBtn.count()) {
    await settingsBtn.click();
    await panel.locator('[data-testid="settings-provider-select"]').selectOption('custom');
    await panel.locator('[data-testid="settings-provider-url"]').fill(url);
    await panel.locator('[data-testid="settings-model-input"]').fill(model);
    await panel.locator('[data-testid="settings-provider-key"]').fill(key);
    await panel.locator('[data-testid="settings-save-provider-btn"]').click();
    return;
  }
  await panel.locator('[data-onb-provider="custom"]').click();
  await panel.locator('[data-testid="onb-custom-url"]').fill(url);
  await panel.locator('[data-testid="onb-custom-model"]').fill(model);
  await panel.locator('[data-testid="onb-api-key"]').fill(key);
  await panel.locator('[data-testid="onb-start-btn"]').click();
}

/**
 * Start a whole-article translation via the decoupled header TranslationPopover.
 */
export async function translateWholeArticle(panel, mode = 'replace') {
  const clearScope = panel.locator('[data-testid="clear-scope-btn"]');
  while (await clearScope.count()) {
    await clearScope.first().click();
  }
  const popover = panel.locator('[data-testid="translation-popover"]');
  if (!(await popover.isVisible().catch(() => false))) {
    await panel.locator('[data-testid="topchrome-translate-btn"]').click();
    await popover.waitFor({ state: 'visible' });
  }
  await popover.locator(`[data-trans-mode="${mode}"]`).click();
}

export const configureProvider = configureCustomProvider;
