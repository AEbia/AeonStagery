import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLI_EXIT_CONFLICT,
  CLI_EXIT_FAILURE,
  CLI_EXIT_OK,
  CLI_EXIT_USAGE,
  parseCliArgs,
  runAeonCli,
} from '../services/cli';
import { HeadlessProjectWorkspace, isHeadlessOpenError, NodeFileAccess } from '../services/headless';
import { modelPerformanceSourceId } from '../services/live2d/PerformancePackageAuthoring';
import { Live2DPerformanceSourceReader } from '../services/live2d/Live2DPerformanceSourceReader';
import { PerformancePackageService } from '../services/live2d/PerformancePackageService';
import { sceneDocumentCodec } from '../services/semantic-scene';

const createdTempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  createdTempDirs.push(dir);
  return dir;
}

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

beforeEach(() => {
  // Only tests that supply their own environment should load a profile.
  vi.stubEnv('AEON_NO_DEFAULT_PROFILE', '1');
  vi.stubEnv('AEON_CLI_PROFILE', undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  while (createdTempDirs.length > 0) {
    const dir = createdTempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('AeonCli args parser', () => {
  it('discovers cli-profile.json and overrides the library root and individual mounts by source', async () => {
    const userData = await makeTempDir('aeon-cli-profile-');
    const profileRoot = path.join(userData, 'profile');
    const envRoot = path.join(userData, 'env');
    const flagRoot = path.join(userData, 'flag');
    const externalMounts = ['base', 'music', 'art'].map((id) => ({ id, path: path.join(profileRoot, id) }));
    await fs.writeFile(path.join(userData, 'cli-profile.json'), JSON.stringify({
      version: 1, libraryRoot: profileRoot, externalMounts,
    }));

    const env = { AEON_USER_DATA: userData };
    expect(parseCliArgs(['catalog'], env)).toMatchObject({
      ok: true, invocation: { libraryRoot: profileRoot, mounts: externalMounts },
    });

    const overrides = {
      ...env,
      AEON_LIBRARY_ROOT: envRoot,
      AEON_CLI_MOUNTS: `music=${path.join(envRoot, 'music')};art=${path.join(envRoot, 'art')}`,
    };
    expect(parseCliArgs(['catalog'], overrides)).toMatchObject({
      ok: true, invocation: { libraryRoot: envRoot },
    });
    const parsed = parseCliArgs(['catalog', '--library-root', flagRoot, '--mount', `art=${flagRoot}`], overrides);
    expect(parsed).toMatchObject({
      ok: true,
      invocation: {
        libraryRoot: flagRoot,
        mounts: [
          { id: 'base', path: path.join(profileRoot, 'base') },
          { id: 'music', path: path.join(envRoot, 'music') },
          { id: 'art', path: flagRoot },
        ],
      },
    });
  });

  it('uses only an initialized userData directory and tolerates missing or corrupt profiles', async () => {
    const userData = await makeTempDir('aeon-cli-user-data-');
    const env = { AEON_E2E_USER_DATA: userData };
    const empty = parseCliArgs(['catalog'], {});
    expect(empty).toMatchObject({ ok: true, invocation: { mounts: [] } });
    if (empty.ok) expect(empty.invocation.libraryRoot).toBeUndefined();
    expect(parseCliArgs(['catalog'], env)).toEqual(empty);

    const filename = path.join(userData, 'cli-profile.json');
    await fs.writeFile(filename, '{broken');
    expect(parseCliArgs(['catalog'], env)).toMatchObject({
      ok: true, invocation: { libraryRoot: userData, mounts: [] },
    });
    await fs.unlink(filename);
    await fs.mkdir(path.join(userData, 'templates'));
    expect(parseCliArgs(['catalog'], env)).toMatchObject({
      ok: true, invocation: { libraryRoot: userData, mounts: [] },
    });
  });

  it('can disable automatic discovery while still using an explicitly selected profile', async () => {
    const userData = await makeTempDir('aeon-cli-custom-profile-');
    const custom = path.join(userData, 'custom.json');
    const libraryRoot = path.join(userData, 'shared');
    await fs.writeFile(path.join(userData, 'cli-profile.json'), JSON.stringify({
      version: 1, externalMounts: [{ id: 'local', path: userData }],
    }));
    await fs.writeFile(custom, JSON.stringify({ version: 1, libraryRoot }));
    const env = { AEON_USER_DATA: userData, AEON_NO_DEFAULT_PROFILE: '1' };
    const disabled = parseCliArgs(['catalog'], env);
    expect(disabled).toMatchObject({ ok: true, invocation: { mounts: [] } });
    if (disabled.ok) expect(disabled.invocation.libraryRoot).toBeUndefined();
    expect(parseCliArgs(['catalog'], { ...env, AEON_CLI_PROFILE: custom })).toMatchObject({
      ok: true, invocation: { libraryRoot, mounts: [] },
    });
  });

  it('parses flat domain commands, env defaults, and repeatable mounts', () => {
    const parsed = parseCliArgs(
      ['catalog', '--mount', 'extra=/tmp/extra', '--kind', 'background', '--dry-run', '--compact'],
      {
        AEON_PROJECT_DIR: '/tmp/proj',
        AEON_SCENE_REL_PATH: 'scenes/main.json',
        AEON_CLI_MOUNTS: 'base=/tmp/base',
        AEON_LIBRARY_ROOT: '/tmp/user-data',
      },
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.invocation.command).toBe('catalog');
    expect(parsed.invocation.projectDir).toBe('/tmp/proj');
    expect(parsed.invocation.sceneRelPath).toBe('scenes/main.json');
    expect(parsed.invocation.libraryRoot).toBe(path.resolve('/tmp/user-data'));
    expect(parsed.invocation.dryRun).toBe(true);
    expect(parsed.invocation.compact).toBe(true);
    expect(parsed.invocation.mounts.map((m) => m.id)).toEqual(['base', 'extra']);
    expect(parsed.invocation.flags).toEqual({ kind: 'background' });

    const overridden = parseCliArgs(['catalog', '--library-root', '/tmp/override'], {
      AEON_LIBRARY_ROOT: '/tmp/env-lib',
    });
    expect(overridden.ok).toBe(true);
    if (overridden.ok) {
      expect(overridden.invocation.libraryRoot).toBe(path.resolve('/tmp/override'));
    }
  });

  it('rejects unknown commands and invalid mount specs', () => {
    expect(parseCliArgs(['unknown']).ok).toBe(false);
    expect(parseCliArgs(['validate', '--mount', 'BAD_ID=/tmp/x']).ok).toBe(false);
    expect(parseCliArgs(['catalog', '--library-root', '   ']).ok).toBe(false);

    const commaPath = parseCliArgs(['catalog'], { AEON_CLI_MOUNTS: 'lib=/tmp/a,b;other=/tmp/c' });
    expect(commaPath.ok).toBe(true);
    if (commaPath.ok) {
      expect(commaPath.invocation.mounts.map((m) => m.id)).toEqual(['lib', 'other']);
      expect(commaPath.invocation.mounts[0]!.path).toBe(path.resolve('/tmp/a,b'));
    }
  });
});

describe('AeonCli command surface', () => {
  it('reports command flags and scopes help without opening a workspace', async () => {
    const help = await runAeonCli(['catalog', '--help']);
    expect(help.outcome.envelope).toMatchObject({ ok: true, data: {
      name: 'catalog', flags: expect.arrayContaining(['--path-prefix', '--capability-text', '--limit']),
    } });
    if (help.outcome.envelope.ok) expect(help.outcome.envelope.data).not.toHaveProperty('transactionSchema');
    const schema = await runAeonCli(['--help']);
    expect(schema.outcome.envelope).toMatchObject({ ok: true, data: {
      commands: expect.arrayContaining([expect.objectContaining({ name: 'init', flags: expect.arrayContaining(['--overwrite']) })]),
      authoringReference: expect.stringContaining('[0.5, 1.15]'),
    } });
  });

  it('protects an existing first scene before writing project metadata', async () => {
    const dir = await makeTempDir('aeon-cli-existing-');
    const file = path.join(dir, 'act1.json');
    await fs.writeFile(file, 'original');
    const result = await runAeonCli(['init', '--project', dir, '--scene', 'act1.json']);
    expect(result.outcome.exitCode).not.toBe(CLI_EXIT_OK);
    expect(await fs.readFile(file, 'utf8')).toBe('original');
    await expect(fs.stat(path.join(dir, 'project.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('creates a custom default scene and applies a camera move to narration', async () => {
    const project = path.join(await makeTempDir('aeon-cli-first-'), 'new');
    const args = ['--project', project];
    for (const invalid of ['../outside.json', 'project.json', 'file.txt']) {
      expect((await runAeonCli(['init', ...args, '--scene', invalid])).outcome.exitCode).not.toBe(CLI_EXIT_OK);
    }
    const scene = 'scenes/act1.json';
    const init = await runAeonCli(['init', ...args, '--scene', scene, '--scene-id', 'act1', '--title', 'Act 1']);
    expect(init.outcome.envelope).toMatchObject({ ok: true, data: { project: {
      defaultSceneId: 'act1', scenes: [{ id: 'act1', path: scene, name: 'Act 1' }],
    } } });
    await expect(fs.stat(path.join(project, 'project/main.scene.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    const result = await runAeonCli(['apply', ...args, '--payload', JSON.stringify({
      kind: 'insertStatement', time: 0, statement: {
        type: 'dialogue', params: { text: 'Narration', durationSeconds: 2 },
        companions: [{ anchor: 'start', offset: 0, type: 'camera', params: {
          mode: 'move', zoom: { kind: 'absolute', value: 1.34 }, durationSeconds: 1,
        } }],
      },
    })]);
    expect(result.outcome.envelope).toMatchObject({ ok: true });
    const saved = JSON.parse(await fs.readFile(path.join(project, scene), 'utf8'));
    expect(saved.sceneId).toBe('act1');
    expect(saved.statements[0].companions[0].params.mode).toBe('move');
  });

  it('exposes schema and command reference without requiring a project', async () => {
    const res = await runAeonCli(['schema', '--family', 'dialogue']);
    expect(res.outcome.exitCode).toBe(CLI_EXIT_OK);
    expect(res.outcome.envelope.ok).toBe(true);
    if (res.outcome.envelope.ok) {
      const data = res.outcome.envelope.data as {
        commands: Array<{ name: string }>;
        appSubcommands: Array<{ name: string }>;
        families: Array<{ family: string }>;
        minimalSceneTemplate: unknown;
        transactionSchema: unknown;
        authoringReference: string;
      };
      expect(data.commands.map((c) => c.name)).toEqual([
        'init',
        'validate',
        'compile',
        'apply',
        'catalog',
        'schema',
        'app',
      ]);
      expect(data.appSubcommands.map((c) => c.name)).toEqual([
        'status', 'open', 'reload', 'snapshot', 'render', 'cancel', 'quit',
      ]);
      expect(data.families).toHaveLength(1);
      expect(data.families[0]!.family).toBe('dialogue');
      const scene = sceneDocumentCodec.parseAndValidate(data.minimalSceneTemplate);
      expect(data.minimalSceneTemplate).toEqual(scene);
      expect(scene).toMatchObject({
        schemaVersion: 5,
        sceneId: expect.stringMatching(/\S/),
        meta: { title: 'Untitled Scene' },
        statements: [],
      });
      expect(data.transactionSchema).toBeDefined();
      expect(data.authoringReference).toContain('dialogue');
    }

    const badFamily = await runAeonCli(['schema', '--family', 'notARealFamily']);
    expect(badFamily.outcome.exitCode).toBe(CLI_EXIT_USAGE);
  });

  it.each([
    ['repeated flags', ['--template', 'demo.base', '--templates', 'demo.art', '--template', 'demo.audio']],
    ['JSON payload', ['--payload', JSON.stringify({ template: 'demo.base', templates: ['demo.art', 'demo.audio'] })]],
  ] as const)('persists enabled template IDs in selection order from %s', async (_, args) => {
    const projectDir = await makeTempDir('aeon-cli-templates-');
    const { outcome } = await runAeonCli(['init', '--project', projectDir, ...args], { env: {} });
    expect(outcome.exitCode, JSON.stringify(outcome.envelope)).toBe(CLI_EXIT_OK);
    const project: unknown = JSON.parse(await fs.readFile(path.join(projectDir, 'project.json'), 'utf8'));
    expect(project).toMatchObject({
      templates: { enabledTemplateIds: ['demo.base', 'demo.art', 'demo.audio'] },
    });
  });

  it('runs init, apply (--dry-run, revision lock, ADR-0031 round-trip), validate, and compile', async () => {
    const tempDir = await makeTempDir('aeon-cli-core-');
    const projectDir = path.join(tempDir, 'demo');

    // 1. init: create project
    const initProj = await runAeonCli([
      'init',
      '--project',
      projectDir,
      '--name',
      'Minimal CLI Demo',
      '--width',
      '1280',
      '--height',
      '720',
      '--fps',
      '30',
    ]);
    expect(initProj.outcome.exitCode).toBe(CLI_EXIT_OK);
    expect(initProj.outcome.envelope.ok).toBe(true);

    // 2. init on existing project: update videoFormat
    const updateFmt = await runAeonCli([
      'init',
      '--project',
      projectDir,
      '--width',
      '1920',
      '--height',
      '1080',
      '--fps',
      '60',
    ]);
    expect(updateFmt.outcome.exitCode).toBe(CLI_EXIT_OK);
    if (updateFmt.outcome.envelope.ok) {
      expect(updateFmt.outcome.envelope.data).toMatchObject({
        mode: 'video-format',
        videoFormat: { width: 1920, height: 1080, fps: 60 },
      });
    }

    // 3. init on existing project with --scene: register new scene
    const initScene = await runAeonCli([
      'init',
      '--project',
      projectDir,
      '--scene',
      'scenes/ep02.json',
      '--title',
      'Episode 2',
    ]);
    expect(initScene.outcome.exitCode).toBe(CLI_EXIT_OK);
    const initialRev = initScene.outcome.envelope.meta.sceneRevision;
    expect(initialRev).toBeTruthy();

    // Inject unknown future field into ep02.json to verify ADR-0031 round-trip preservation
    const scenePath = path.join(projectDir, 'scenes', 'ep02.json');
    const rawScene = JSON.parse(await fs.readFile(scenePath, 'utf8')) as Record<string, unknown>;
    rawScene.futureExtension = { preserved: true };
    await fs.writeFile(scenePath, JSON.stringify(rawScene, null, 2), 'utf8');

    // Get updated revision via validate
    const beforeValidate = await runAeonCli([
      'validate',
      '--project',
      projectDir,
      '--scene',
      'scenes/ep02.json',
    ]);
    expect(beforeValidate.outcome.exitCode).toBe(CLI_EXIT_OK);
    const revBeforeApply = beforeValidate.outcome.envelope.meta.sceneRevision!;

    // 4. apply --dry-run (accepts single operation object directly)
    const dryApply = await runAeonCli([
      'apply',
      '--project',
      projectDir,
      '--scene',
      'scenes/ep02.json',
      '--dry-run',
      '--payload',
      JSON.stringify({
        kind: 'insertStatement',
        time: 0,
        statement: { type: 'dialogue', params: { text: 'Dry run', durationSeconds: 2 } },
      }),
    ]);
    expect(dryApply.outcome.exitCode).toBe(CLI_EXIT_OK);
    expect(dryApply.outcome.envelope.meta.dryRun).toBe(true);
    expect(dryApply.outcome.envelope.meta.sceneRevision).toBe(revBeforeApply);
    if (dryApply.outcome.envelope.ok) {
      expect((dryApply.outcome.envelope.data as { status: string }).status).toBe('dry_run');
    }

    // 5. apply with stale --expected-revision returns exit code 3
    const conflict = await runAeonCli([
      'apply',
      '--project',
      projectDir,
      '--scene',
      'scenes/ep02.json',
      '--expected-revision',
      '0000000000000000',
      '--payload',
      JSON.stringify([
        {
          kind: 'insertStatement',
          time: 0,
          statement: { type: 'dialogue', params: { text: 'Blocked', durationSeconds: 2 } },
        },
      ]),
    ]);
    expect(conflict.outcome.exitCode).toBe(CLI_EXIT_CONFLICT);

    // 6. apply batch array via --input - (stdin)
    const applied = await runAeonCli(
      [
        'apply',
        '--project',
        projectDir,
        '--scene',
        'scenes/ep02.json',
        '--expected-revision',
        revBeforeApply,
        '--input',
        '-',
      ],
      {
        readStdin: async () =>
          JSON.stringify([
            {
              kind: 'insertStatement',
              time: 0,
              statement: { type: 'dialogue', params: { text: 'Line 1', durationSeconds: 2.5 } },
            },
            {
              kind: 'insertStatement',
              time: 3,
              statement: { type: 'dialogue', params: { text: 'Line 2', durationSeconds: 2 } },
            },
          ]),
      },
    );
    expect(applied.outcome.exitCode).toBe(CLI_EXIT_OK);
    expect(applied.outcome.envelope.meta.sceneRevision).not.toBe(revBeforeApply);

    // Confirm unknown field survived round-trip save
    const savedRaw = JSON.parse(await fs.readFile(scenePath, 'utf8')) as Record<string, unknown>;
    expect(savedRaw.futureExtension).toEqual({ preserved: true });

    // 7. validate --strict and compile
    const validRes = await runAeonCli([
      'validate',
      '--project',
      projectDir,
      '--scene',
      'scenes/ep02.json',
      '--strict',
    ]);
    expect(validRes.outcome.exitCode).toBe(CLI_EXIT_OK);

    const compiled = await runAeonCli([
      'compile',
      '--project',
      projectDir,
      '--scene',
      'scenes/ep02.json',
    ]);
    expect(compiled.outcome.exitCode).toBe(CLI_EXIT_OK);
    if (compiled.outcome.envelope.ok) {
      const data = compiled.outcome.envelope.data as {
        durationSeconds: number;
        statementCount: number;
      };
      expect(data.statementCount).toBe(2);
      expect(data.durationSeconds).toBeGreaterThanOrEqual(5);
    }
  });

  it('queries mounted catalog assets and catches broken references with validate --strict', async () => {
    const tempDir = await makeTempDir('aeon-cli-catalog-');
    const projectDir = path.join(tempDir, 'proj');
    const mountDir = path.join(tempDir, 'lib');
    await fs.mkdir(path.join(mountDir, 'background'), { recursive: true });
    await fs.writeFile(
      path.join(mountDir, 'background', 'sky.png'),
      Buffer.from(TINY_PNG_BASE64, 'base64'),
    );

    const initRes = await runAeonCli(['init', '--project', projectDir, '--name', 'Catalog Test']);
    expect(initRes.outcome.exitCode).toBe(CLI_EXIT_OK);

    // Search mounted assets
    const searchRes = await runAeonCli([
      'catalog',
      '--project',
      projectDir,
      '--mount',
      `lib=${mountDir}`,
      '--namespace',
      'mount:lib',
    ]);
    expect(searchRes.outcome.exitCode).toBe(CLI_EXIT_OK);
    expect(searchRes.outcome.envelope.ok).toBe(true);

    // Inspect a mounted asset reference
    const inspectRes = await runAeonCli([
      'catalog',
      '--project',
      projectDir,
      '--mount',
      `lib=${mountDir}`,
      '--reference',
      '@mount/lib/background/sky.png',
    ]);
    expect(inspectRes.outcome.exitCode).toBe(CLI_EXIT_OK);
    if (inspectRes.outcome.envelope.ok) {
      const data = inspectRes.outcome.envelope.data as { exists: boolean; bindable: boolean };
      expect(data.exists).toBe(true);
      expect(data.bindable).toBe(true);
    }

    // Apply a valid background reference, then corrupt it on disk and verify validate --strict catches it
    const applyOk = await runAeonCli([
      'apply',
      '--project',
      projectDir,
      '--mount',
      `lib=${mountDir}`,
      '--payload',
      JSON.stringify({
        kind: 'insertStatement',
        time: 0,
        statement: {
          type: 'environmentLayer',
          params: { mode: 'set', layerId: 'bg', image: '@mount/lib/background/sky.png' },
        },
      }),
    ]);
    expect(applyOk.outcome.exitCode).toBe(CLI_EXIT_OK);

    const projectMeta = JSON.parse(
      await fs.readFile(path.join(projectDir, 'project.json'), 'utf8'),
    ) as { scenes: Array<{ path: string }> };
    const sceneFile = path.join(projectDir, projectMeta.scenes[0]!.path);
    const sceneJson = (await fs.readFile(sceneFile, 'utf8')).replace('sky.png', 'missing.png');
    await fs.writeFile(sceneFile, sceneJson, 'utf8');

    const strictFail = await runAeonCli([
      'validate',
      '--project',
      projectDir,
      '--mount',
      `lib=${mountDir}`,
      '--strict',
    ]);
    expect(strictFail.outcome.exitCode).toBe(CLI_EXIT_FAILURE);
    expect(strictFail.outcome.envelope.ok).toBe(false);
  });

  it('protects existing projects in init, merges partial videoFormat, and validates flags strictly', async () => {
    const tempDir = await makeTempDir('aeon-cli-safety-');
    const projectDir = path.join(tempDir, 'proj');

    const created = await runAeonCli([
      'init',
      '--project',
      projectDir,
      '--name',
      'Safety Demo',
      '--width',
      '1280',
      '--height',
      '720',
      '--fps',
      '60',
    ]);
    expect(created.outcome.exitCode).toBe(CLI_EXIT_OK);
    const beforeProjectJson = await fs.readFile(path.join(projectDir, 'project.json'), 'utf8');

    // Re-running bare init must NOT overwrite existing project.json
    const dupInit = await runAeonCli(['init', '--project', projectDir]);
    expect(dupInit.outcome.exitCode).toBe(CLI_EXIT_CONFLICT);
    expect(await fs.readFile(path.join(projectDir, 'project.json'), 'utf8')).toBe(beforeProjectJson);

    // Invalid numeric flag must fail with usage error without wiping project
    const badWidth = await runAeonCli(['init', '--project', projectDir, '--width', 'notanumber']);
    expect(badWidth.outcome.exitCode).toBe(CLI_EXIT_USAGE);
    expect(await fs.readFile(path.join(projectDir, 'project.json'), 'utf8')).toBe(beforeProjectJson);

    // Partial --fps update preserves existing 1280x720 even when AEON_SCENE_REL_PATH is set in env
    const partialFps = await runAeonCli(
      ['init', '--project', projectDir, '--fps', '30'],
      { env: { AEON_SCENE_REL_PATH: 'scenes/env-only.json' } },
    );
    expect(partialFps.outcome.exitCode).toBe(CLI_EXIT_OK);
    if (partialFps.outcome.envelope.ok) {
      expect(partialFps.outcome.envelope.data).toMatchObject({
        mode: 'video-format',
        videoFormat: { width: 1280, height: 720, fps: 30 },
      });
    }

    // Scene path containment rejects traversal / drive paths, allows benign ".." inside filenames
    const escapeScene = await runAeonCli(['init', '--project', projectDir, '--scene', '../escape.json']);
    expect(escapeScene.outcome.exitCode).toBe(CLI_EXIT_USAGE);
    const driveScene = await runAeonCli(['init', '--project', projectDir, '--scene', 'C:/escape.json']);
    expect(driveScene.outcome.exitCode).toBe(CLI_EXIT_USAGE);
    const benignDots = await runAeonCli(['init', '--project', projectDir, '--scene', 'scenes/ep..02.json']);
    expect(benignDots.outcome.exitCode).toBe(CLI_EXIT_OK);

    // defaultSceneId selects the default scene when --scene is omitted
    const meta = JSON.parse(await fs.readFile(path.join(projectDir, 'project.json'), 'utf8')) as {
      defaultSceneId: string;
      scenes: Array<{ id: string; path: string }>;
    };
    const ep02Entry = meta.scenes.find((s) => s.path === 'scenes/ep..02.json')!;
    meta.defaultSceneId = ep02Entry.id;
    await fs.writeFile(path.join(projectDir, 'project.json'), JSON.stringify(meta, null, 2), 'utf8');
    const compiledDefault = await runAeonCli(['compile', '--project', projectDir]);
    expect(compiledDefault.outcome.exitCode).toBe(CLI_EXIT_OK);
    if (compiledDefault.outcome.envelope.ok) {
      expect((compiledDefault.outcome.envelope.data as { title: string }).title).toBe('ep..02');
    }

    // Unknown flags, malformed catalog flags, and combining --input + --payload fail with usage error
    const unknownFlag = await runAeonCli(['catalog', '--project', projectDir, '--charcter', 'alice']);
    expect(unknownFlag.outcome.exitCode).toBe(CLI_EXIT_USAGE);
    const badLimit = await runAeonCli(['catalog', '--project', projectDir, '--limit', '10.5']);
    expect(badLimit.outcome.exitCode).toBe(CLI_EXIT_USAGE);
    const badPosition = await runAeonCli([
      'catalog',
      '--project',
      projectDir,
      '--character',
      'alice',
      '--position',
      '{not-json',
    ]);
    expect(badPosition.outcome.exitCode).toBe(CLI_EXIT_USAGE);
    const bothInputs = await runAeonCli([
      'apply',
      '--project',
      projectDir,
      '--input',
      '-',
      '--payload',
      '[]',
    ]);
    expect(bothInputs.outcome.exitCode).toBe(CLI_EXIT_USAGE);

    // Programmatic workspace rejects stale in-memory revision even if disk matches expectedRevision
    const ws = await HeadlessProjectWorkspace.open({ projectDir });
    expect(isHeadlessOpenError(ws)).toBe(false);
    if (!isHeadlessOpenError(ws)) {
      const diskScene = await fs.readFile(ws.sceneAbsPath, 'utf8');
      const mutated = `${diskScene}\n`;
      await fs.writeFile(ws.sceneAbsPath, mutated, 'utf8');
      const wsFresh = await HeadlessProjectWorkspace.open({ projectDir });
      expect(isHeadlessOpenError(wsFresh)).toBe(false);
      if (!isHeadlessOpenError(wsFresh)) {
        const res = await ws.dispatchTool(
          'applyAuthoringTransaction',
          { version: 1, operations: [] },
          { expectedRevision: wsFresh.sceneRevision },
        );
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.code).toBe('revision_conflict');
      }
    }
  });

  it('discovers cross-project shared performance packages via --library-root and AEON_LIBRARY_ROOT', async () => {
    const tempDir = await makeTempDir('aeon-cli-shared-lib-');
    const libraryRoot = path.join(tempDir, 'user-data');
    const sourceDir = path.join(tempDir, 'source');
    const projectDir = path.join(tempDir, 'project');
    await fs.mkdir(libraryRoot, { recursive: true });
    await fs.mkdir(sourceDir, { recursive: true });

    await fs.writeFile(
      path.join(sourceDir, 'wave.motion3.json'),
      JSON.stringify({
        Version: 3,
        Meta: { Duration: 1.5, Fps: 30 },
        Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 0, 1.5, 10] }],
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(sourceDir, 'smile.exp3.json'),
      JSON.stringify({
        Type: 'Live2D Expression',
        Parameters: [{ Id: 'ParamAngleX', Value: 1, Blend: 'Add' }],
      }),
      'utf8',
    );
    const sourceModel = path.join(sourceDir, 'source.model3.json');
    await fs.writeFile(
      sourceModel,
      JSON.stringify({
        Version: 3,
        FileReferences: {
          Moc: 'source.moc3',
          Textures: [],
          Motions: { 'mygo/anon/wave': [{ File: 'wave.motion3.json', FadeInTime: 0.2 }] },
          Expressions: [{ Name: 'mygo/anon/smile', File: 'smile.exp3.json' }],
        },
      }),
      'utf8',
    );

    const nodeFiles = new NodeFileAccess();
    const resolveSource = async (reference: string) => reference;
    const read = await new Live2DPerformanceSourceReader(nodeFiles, resolveSource).read(sourceModel);
    const packageService = new PerformancePackageService(nodeFiles, {
      getProjectRoot: () => null,
      getLibraryRoot: async () => libraryRoot,
      resolveForRead: resolveSource,
    });
    await packageService.savePackage({
      id: 'shared-actions',
      name: 'Shared actions',
      roles: [{ name: 'anon' }],
      entries: read.entries.map((entry, index) => ({
        id: `entry-${index}`,
        kind: entry.identity.kind,
        sourceKey: entry.identity.key,
        owner: 'anon',
        description: `Shared meaning ${index}`,
        source: { kind: 'model', model: sourceModel, resourceId: modelPerformanceSourceId(entry) },
      })),
    });

    const initProj = await runAeonCli(['init', '--project', projectDir, '--name', 'SharedLibDemo']);
    expect(initProj.outcome.exitCode).toBe(CLI_EXIT_OK);
    const initScene = await runAeonCli([
      'init',
      '--project',
      projectDir,
      '--scene',
      'scenes/main.json',
      '--title',
      'Main',
    ]);
    expect(initScene.outcome.exitCode).toBe(CLI_EXIT_OK);

    const modelsDir = path.join(projectDir, 'assets', 'characters', 'anon');
    await fs.mkdir(modelsDir, { recursive: true });
    await fs.writeFile(
      path.join(modelsDir, 'anon.model3.json'),
      JSON.stringify({ Version: 3, FileReferences: { Moc: 'anon.moc3', Textures: [] } }),
      'utf8',
    );
    await fs.writeFile(path.join(modelsDir, 'anon.moc3'), 'moc', 'utf8');

    const scenePath = path.join(projectDir, 'scenes', 'main.json');
    const scene = JSON.parse(await fs.readFile(scenePath, 'utf8')) as {
      meta: { characters: Array<{ id: string; name: string; model: string }> };
    };
    scene.meta.characters = [
      { id: 'anon', name: 'Anon', model: 'assets/characters/anon/anon.model3.json' },
    ];
    await fs.writeFile(scenePath, JSON.stringify(scene, null, 2), 'utf8');

    type CapabilityResult = {
      entries: Array<{
        kind: 'motion' | 'expression';
        key: string;
        source?: 'package' | 'native' | 'externalFile';
        packageName?: string;
      }>;
    };

    const withoutLibrary = await runAeonCli([
      'catalog',
      '--project',
      projectDir,
      '--scene',
      'scenes/main.json',
      '--character',
      'anon',
    ]);
    expect(withoutLibrary.outcome.envelope.ok, JSON.stringify(withoutLibrary.outcome.envelope)).toBe(true);
    expect(withoutLibrary.outcome.exitCode).toBe(CLI_EXIT_OK);
    if (withoutLibrary.outcome.envelope.ok) {
      const { entries } = withoutLibrary.outcome.envelope.data as CapabilityResult;
      expect(entries.some((item) => item.source === 'package')).toBe(false);
    }

    const withFlag = await runAeonCli([
      'catalog',
      '--project',
      projectDir,
      '--scene',
      'scenes/main.json',
      '--library-root',
      libraryRoot,
      '--character',
      'anon',
    ]);
    expect(withFlag.outcome.envelope.ok, JSON.stringify(withFlag.outcome.envelope)).toBe(true);
    expect(withFlag.outcome.exitCode).toBe(CLI_EXIT_OK);
    if (withFlag.outcome.envelope.ok) {
      const { entries } = withFlag.outcome.envelope.data as CapabilityResult;
      expect(entries.some((item) => item.kind === 'motion' && item.source === 'package' && item.key.includes('wave') && item.packageName === 'Shared actions')).toBe(true);
      expect(entries.some((item) => item.kind === 'expression' && item.source === 'package' && item.key.includes('smile') && item.packageName === 'Shared actions')).toBe(true);
    }

    const withEnv = await runAeonCli(
      ['catalog', '--project', projectDir, '--scene', 'scenes/main.json', '--character', 'anon'],
      { env: { AEON_LIBRARY_ROOT: libraryRoot } },
    );
    expect(withEnv.outcome.envelope.ok, JSON.stringify(withEnv.outcome.envelope)).toBe(true);
    expect(withEnv.outcome.exitCode).toBe(CLI_EXIT_OK);
    if (withEnv.outcome.envelope.ok) {
      const { entries } = withEnv.outcome.envelope.data as CapabilityResult;
      expect(entries.some((item) => item.kind === 'motion' && item.source === 'package' && item.key.includes('wave'))).toBe(true);
    }
  });

  it('spawns scripts/aeon-cli.ts with pure JSON stdout', () => {
    const tsxCli = path.resolve('node_modules/tsx/dist/cli.mjs');
    const cliScript = path.resolve('scripts/aeon-cli.ts');

    const proc = spawnSync(process.execPath, [tsxCli, cliScript, 'schema', '--family', 'camera', '--compact'], {
      encoding: 'utf8',
    });
    expect(proc.status).toBe(CLI_EXIT_OK);
    const parsed = JSON.parse(proc.stdout.trim()) as { ok: boolean; command: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.command).toBe('schema');
  });

  it('enforces payload validation, library-root in init, symlink containment, ./ scene paths, and missing-scene revision checks', async () => {
    const tempDir = await makeTempDir('aeon-cli-fixes-');
    const projectDir = path.join(tempDir, 'proj');
    const outsideDir = path.join(tempDir, 'outside');
    const badLibRoot = path.join(tempDir, 'bad-lib');
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.mkdir(path.join(badLibRoot, 'templates', 'broken'), { recursive: true });
    await fs.writeFile(
      path.join(badLibRoot, 'templates', 'broken', 'manifest.json'),
      JSON.stringify({ legacy: true }),
      'utf8',
    );

    // init honors --library-root and surfaces invalid template packages
    const badInit = await runAeonCli(['init', '--project', projectDir, '--library-root', badLibRoot]);
    expect(badInit.outcome.exitCode).toBe(CLI_EXIT_FAILURE);
    expect(badInit.outcome.envelope.ok).toBe(false);
    if (!badInit.outcome.envelope.ok) {
      expect(badInit.outcome.envelope.error.code).toBe('invalid_template_packages');
    }

    // Create valid project and verify --payload rejects unknown keys and primitives on non-apply commands
    const created = await runAeonCli(['init', '--project', projectDir, '--name', 'Fixes Demo']);
    expect(created.outcome.exitCode).toBe(CLI_EXIT_OK);
    const typoPayload = await runAeonCli(['catalog', '--project', projectDir, '--payload', '{"charcter":"alice"}']);
    expect(typoPayload.outcome.exitCode).toBe(CLI_EXIT_USAGE);
    const nullPayload = await runAeonCli(['catalog', '--project', projectDir, '--payload', 'null']);
    expect(nullPayload.outcome.exitCode).toBe(CLI_EXIT_USAGE);

    // ./ prefix matches registered scene path
    const initScene = await runAeonCli(['init', '--project', projectDir, '--scene', 'scenes/main.json', '--title', 'Main']);
    expect(initScene.outcome.exitCode).toBe(CLI_EXIT_OK);
    const compiledDotSlash = await runAeonCli(['compile', '--project', projectDir, '--scene', './scenes/main.json']);
    expect(compiledDotSlash.outcome.exitCode).toBe(CLI_EXIT_OK);

    // Symlink escape rejected by createScene and open
    const linkDir = path.join(projectDir, 'linked');
    await fs.symlink(outsideDir, linkDir, 'dir');
    const escapeCreate = await runAeonCli(['init', '--project', projectDir, '--scene', 'linked/escape.json']);
    expect(escapeCreate.outcome.exitCode).toBe(CLI_EXIT_USAGE);

    const outsideScene = path.join(outsideDir, 'ext.json');
    await fs.writeFile(outsideScene, await fs.readFile(path.join(projectDir, 'scenes', 'main.json'), 'utf8'), 'utf8');
    const metaPath = path.join(projectDir, 'project.json');
    const meta = JSON.parse(await fs.readFile(metaPath, 'utf8')) as {
      scenes: Array<{ id: string; name: string; path: string }>;
    };
    meta.scenes.push({ id: 'linked-ext', name: 'Ext', path: 'linked/ext.json' });
    await fs.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8');
    const openedEscape = await HeadlessProjectWorkspace.open({ projectDir, sceneRelPath: 'linked/ext.json' });
    expect(isHeadlessOpenError(openedEscape)).toBe(true);
    if (isHeadlessOpenError(openedEscape)) {
      expect(openedEscape.code).toBe('invalid_scene');
    }

    // Externally deleted scene file returns scene_not_found instead of throwing
    const ws = await HeadlessProjectWorkspace.open({ projectDir, sceneRelPath: 'scenes/main.json' });
    expect(isHeadlessOpenError(ws)).toBe(false);
    if (!isHeadlessOpenError(ws)) {
      await fs.rm(ws.sceneAbsPath);
      const res = await ws.dispatchTool(
        'applyAuthoringTransaction',
        { version: 1, operations: [] },
        { expectedRevision: ws.sceneRevision },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('scene_not_found');
    }
  });

  it('reuses a per-pass catalog read session during apply/validate and reports motion_unavailable for missing slash-prefixed keys', async () => {
    const tempDir = await makeTempDir('aeon-cli-perf-session-');
    const projectDir = path.join(tempDir, 'proj');
    const mountDir = path.join(tempDir, 'mount');
    const libraryRoot = path.join(tempDir, 'lib');
    const modelDir = path.join(mountDir, 'figure', 'soyo');
    const modelPath = path.join(modelDir, 'soyo.model3.json');
    await fs.mkdir(modelDir, { recursive: true });
    await fs.mkdir(path.join(libraryRoot, 'templates'), { recursive: true });
    await fs.writeFile(
      path.join(modelDir, 'mtn.motion3.json'),
      JSON.stringify({ Version: 3, Meta: { Duration: 1 }, Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 0, 1, 1] }] }),
      'utf8',
    );
    await fs.writeFile(
      path.join(modelDir, 'exp.exp3.json'),
      JSON.stringify({ Type: 'Live2D Expression', Parameters: [{ Id: 'ParamEyeLOpen', Value: 1, Blend: 'Add' }] }),
      'utf8',
    );
    const motions: Record<string, Array<{ File: string }>> = {};
    for (let i = 0; i < 200; i++) {
      motions[`mygo/soyo/mtn_bulk_${i}`] = [{ File: 'mtn.motion3.json' }];
    }
    await fs.writeFile(
      modelPath,
      JSON.stringify({
        Version: 3,
        FileReferences: {
          Moc: 'soyo.moc3',
          Textures: [],
          Motions: motions,
          Expressions: [{ Name: 'mygo/soyo/exp_smile01', File: 'exp.exp3.json' }],
        },
      }),
      'utf8',
    );

    // Install a shared performance package so resolveAuthoredSelection exercises the package fallback path.
    const nodeFiles = new NodeFileAccess();
    const resolveModel = async (ref: string) => ref === '@mount/game/figure/soyo/soyo.model3.json'
      ? modelPath
      : path.resolve(modelDir, ref.replace(/^@mount\/game\/figure\/soyo\//, ''));
    const read = await new Live2DPerformanceSourceReader(nodeFiles, resolveModel).read('@mount/game/figure/soyo/soyo.model3.json');
    const firstMotion = read.entries.find((entry) => entry.identity.key === 'mygo/soyo/mtn_bulk_0')!;
    const pkgService = new PerformancePackageService(nodeFiles, {
      getProjectRoot: () => null,
      getLibraryRoot: async () => libraryRoot,
      resolveForRead: resolveModel,
    });
    await pkgService.savePackage({
      id: 'actions.test-pack',
      name: 'Test Pack',
      roles: [{ name: 'mygo/soyo' }],
      entries: [{
        id: 'bulk-0',
        kind: 'motion',
        sourceKey: 'mygo/soyo/mtn_bulk_0',
        owner: 'mygo/soyo',
        description: 'Bulk 0',
        source: { kind: 'model', model: '@mount/game/figure/soyo/soyo.model3.json', resourceId: modelPerformanceSourceId(firstMotion) },
      }],
    });

    expect((await runAeonCli(['init', '--project', projectDir, '--name', 'Perf Session'])).outcome.exitCode).toBe(CLI_EXIT_OK);
    const scenePath = path.join(projectDir, 'project', 'main.scene.json');
    const scene = JSON.parse(await fs.readFile(scenePath, 'utf8')) as {
      meta: Record<string, unknown>;
    };
    scene.meta.characters = [{
      id: 'soyo',
      name: 'Soyo',
      model: '@mount/game/figure/soyo/soyo.model3.json',
    }];
    await fs.writeFile(scenePath, JSON.stringify(scene, null, 2), 'utf8');

    const validOps = Array.from({ length: 25 }, (_, i) => ({
      kind: 'insertStatement',
      time: i,
      statement: {
        type: 'characterPerformance',
        params: {
          target: 'soyo',
          motion: { kind: 'resource', key: `mygo/soyo/mtn_bulk_${i}` },
          expression: 'mygo/soyo/exp_smile01',
        },
      },
    }));

    const readSpy = vi.spyOn(NodeFileAccess.prototype, 'readFile');
    try {
      const applied = await runAeonCli([
        'apply',
        '--project', projectDir,
        '--mount', `game=${mountDir}`,
        '--library-root', libraryRoot,
        '--payload', JSON.stringify({ version: 1, operations: validOps }),
      ]);
      expect(applied.outcome.exitCode, JSON.stringify(applied.outcome.envelope)).toBe(CLI_EXIT_OK);
      const modelReadsDuringApply = readSpy.mock.calls.filter(([filePath]) => path.resolve(filePath) === path.resolve(modelPath));
      expect(modelReadsDuringApply).toHaveLength(1);

      readSpy.mockClear();
      const validated = await runAeonCli([
        'validate',
        '--strict',
        '--project', projectDir,
        '--mount', `game=${mountDir}`,
        '--library-root', libraryRoot,
      ]);
      expect(validated.outcome.exitCode, JSON.stringify(validated.outcome.envelope)).toBe(CLI_EXIT_OK);
      const modelReadsDuringValidate = readSpy.mock.calls.filter(([filePath]) => path.resolve(filePath) === path.resolve(modelPath));
      expect(modelReadsDuringValidate).toHaveLength(1);

      // Missing opaque SDK key with '/' must fail with motion_unavailable, not model_capabilities_unavailable.
      readSpy.mockClear();
      const missingKeyApply = await runAeonCli([
        'apply',
        '--dry-run',
        '--project', projectDir,
        '--mount', `game=${mountDir}`,
        '--library-root', libraryRoot,
        '--payload', JSON.stringify({
          version: 1,
          operations: [{
            kind: 'insertStatement',
            time: 30,
            statement: {
              type: 'characterPerformance',
              params: {
                target: 'soyo',
                motion: { kind: 'resource', key: 'mygo/soyo/mtn_nonexistent_999' },
              },
            },
          }],
        }),
      ]);
      expect(missingKeyApply.outcome.exitCode).toBe(CLI_EXIT_FAILURE);
      expect(missingKeyApply.outcome.envelope.ok).toBe(false);
      if (!missingKeyApply.outcome.envelope.ok) {
        expect(missingKeyApply.outcome.envelope.error.code).toBe('resource_validation_failed');
        expect(missingKeyApply.outcome.envelope.error.diagnostics).toContainEqual(
          expect.objectContaining({
            code: 'motion_unavailable',
            message: expect.stringContaining('mygo/soyo/mtn_nonexistent_999'),
          }),
        );
      }
      // Fallback resolution must also reuse the read session's model read without re-reading disk.
      const modelReadsDuringMissing = readSpy.mock.calls.filter(([filePath]) => path.resolve(filePath) === path.resolve(modelPath));
      expect(modelReadsDuringMissing).toHaveLength(1);
    } finally {
      readSpy.mockRestore();
    }
  });
});
