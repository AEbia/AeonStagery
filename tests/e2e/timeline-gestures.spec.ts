import { expect, test } from '@playwright/test';
import { captureFailureArtifacts, launchAeonApp, stopAeonApp, type LaunchedAeonApp } from './helpers/electronApp';
import { openFixtureProject } from './helpers/editorUi';
import { cleanupFixtureProject, createSavedFixtureProject } from './helpers/fixtureProject';

for (const layout of ['tracks', 'list'] as const) {
  test(`track clicks, cancelled drags and intentional moves in the ${layout} layout`, async ({}, testInfo) => {
    const name = `E2E Gestures ${layout}`;
    const fixture = await createSavedFixtureProject({ name });
    let launched: LaunchedAeonApp | null = null;
    let failed = false;
    try {
      launched = await launchAeonApp(fixture.projectFilePath, testInfo);
      const { page } = launched;
      await page.evaluate(mode => {
        const key = 'aeonstagery_settings';
        localStorage.setItem(key, JSON.stringify({
          ...JSON.parse(localStorage.getItem(key) || '{}'),
          workbenchTimelineLayoutMode: mode,
          showLive2DRuntimeSetupOnStartup: false,
        }));
      }, layout);
      await page.reload();
      await openFixtureProject(page, name);
      await expect(page.locator('.bottom-panel')).toHaveAttribute('data-timeline-layout', layout);
      const block = page.getByTestId('timeline-track-block').first();
      const hud = page.getByTestId('timeline-feedback-hud');
      await expect(block).toHaveAttribute('data-action-time', '1');
      await expect(block).toHaveAttribute('data-action-duration', '2');

      for (const target of [block, block.getByTestId('timeline-resize-handle')]) {
        await target.hover();
        const box = (await target.boundingBox())!;
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        await page.mouse.down();
        await page.mouse.move(x + 4, y + 12);
        await expect(block).toHaveAttribute('aria-pressed', 'true');
        await expect(hud).toHaveCount(0);
        await page.mouse.move(x + 68, y);
        await expect(hud).toBeVisible();
        await page.keyboard.press('Escape');
        await page.mouse.up();
        await expect(hud).toHaveCount(0);
        await expect(block).toHaveAttribute('data-action-time', '1');
        await expect(block).toHaveAttribute('data-action-duration', '2');
      }

      await block.hover();
      const box = (await block.boundingBox())!;
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 90, box.y + box.height / 2, { steps: 5 });
      await page.mouse.up();
      await expect.poll(async () => Number(await block.getAttribute('data-action-time'))).toBeGreaterThan(1);
    } catch (error) {
      failed = true;
      await captureFailureArtifacts(launched?.page, testInfo);
      throw error;
    } finally {
      await stopAeonApp(launched, failed);
      await cleanupFixtureProject(fixture);
    }
  });
}
