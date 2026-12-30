import { expect, test } from '@playwright/test';
import { captureFailureArtifacts, launchAeonApp, stopAeonApp, type LaunchedAeonApp } from './helpers/electronApp';
import { openFixtureProject } from './helpers/editorUi';
import { cleanupFixtureProject, createEmptyFixtureProject } from './helpers/fixtureProject';

test('closing the scene JSON editor immediately after focus handles pending word highlights', async ({}, testInfo) => {
  const fixture = await createEmptyFixtureProject();
  let launched: LaunchedAeonApp | null = null;
  let failed = false;

  try {
    launched = await launchAeonApp(fixture.projectFilePath, testInfo);
    const { page } = launched;
    await openFixtureProject(page);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));

    const open = page.getByRole('button', { name: '场景 JSON', exact: true });
    const editor = page.getByTestId('raw-script-view');
    const schemaKey = editor.locator('.view-lines').getByText('schemaVersion');
    await open.click();
    await expect(schemaKey).toBeVisible();

    // Focus and unmount in one task, before Monaco's 50 ms highlight timer fires.
    await page.getByRole('button', { name: '返回属性检查器' }).evaluate(button => {
      const input = document.querySelector<HTMLElement>('.monaco-editor .inputarea, .monaco-editor .native-edit-context');
      if (!input) throw new Error('Missing Monaco input');
      input.focus();
      if (document.activeElement !== input) throw new Error('Monaco did not receive focus');
      button.click();
    });
    await expect(editor).toHaveCount(0);

    // Reopening must still load word highlighting and the JSON diagnostics worker.
    await open.click();
    await schemaKey.click();
    await expect(editor.locator('.wordHighlightText').first()).toBeVisible();
    await page.keyboard.press('Home');
    await page.keyboard.insertText('!');
    await expect(editor.locator('.squiggly-error').first()).toBeVisible();
    await page.keyboard.press('Backspace');
    await expect(editor.locator('.squiggly-error')).toHaveCount(0);
    expect(errors).toEqual([]);
  } catch (error) {
    failed = true;
    await captureFailureArtifacts(launched?.page, testInfo);
    throw error;
  } finally {
    await stopAeonApp(launched, failed);
    await cleanupFixtureProject(fixture);
  }
});
