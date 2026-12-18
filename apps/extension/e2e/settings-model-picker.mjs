// Select a model in the React SettingsView via the discovered <select> when
// available or by filling the explicit model ID input.
export async function selectSettingsModel(page, id) {
  const select = page.locator('[data-testid="settings-model-select"]');
  if (await select.count()) {
    const optionCount = await select.locator(`option[value="${id}"]`).count();
    if (optionCount > 0) {
      await select.selectOption(id);
      return;
    }
  }
  const input = page.locator('[data-testid="settings-model-input"]');
  await input.fill(id);
}
