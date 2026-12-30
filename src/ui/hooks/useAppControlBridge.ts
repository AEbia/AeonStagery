import { useEffect, useRef, useState } from 'react';
import type { ExternalLibraryMount } from '../../api/types/project';
import type { BootstrapContext } from '../../engine/Bootstrapper';
import { AppControlRendererBridge } from '../../services/app-control/AppControlRendererBridge';

function normalizeMountPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').trim().replace(/\/+$/, '');
}

function normalizeMounts(mounts: readonly ExternalLibraryMount[]): ExternalLibraryMount[] {
  const byId = new Map<string, ExternalLibraryMount>();
  for (const mount of mounts) {
    const id = mount.id.trim();
    const mountPath = normalizeMountPath(mount.path);
    if (!id || !mountPath) continue;
    byId.set(id, { id, path: mountPath });
  }
  return [...byId.values()];
}

function mountsSignature(mounts: readonly ExternalLibraryMount[]): string {
  return normalizeMounts(mounts)
    .map(mount => `${mount.id}\u0000${mount.path}`)
    .join('\n');
}

export function mergeExternalLibraryMounts(
  localMounts: readonly ExternalLibraryMount[],
  profileMounts: readonly ExternalLibraryMount[],
): ExternalLibraryMount[] {
  const merged = new Map<string, ExternalLibraryMount>();
  // Prefer persisted CLI profile mounts shared across origins and processes.
  for (const mount of normalizeMounts(profileMounts)) {
    merged.set(mount.id, mount);
  }
  // Retain any origin-local mounts not yet persisted in cli-profile.json.
  for (const mount of normalizeMounts(localMounts)) {
    if (!merged.has(mount.id)) {
      merged.set(mount.id, mount);
    }
  }
  return [...merged.values()];
}

export function useAppControlBridge(
  context: BootstrapContext,
  initialized: boolean,
  mounts: readonly ExternalLibraryMount[],
  onHydrateMounts?: (mounts: ExternalLibraryMount[], explicit?: boolean) => void,
): void {
  // Serialize profile writes so a slow earlier update cannot replace newer mounts.
  const profileWrite = useRef(Promise.resolve());
  const mountsRef = useRef(mounts);
  mountsRef.current = mounts;
  const onHydrateMountsRef = useRef(onHydrateMounts);
  onHydrateMountsRef.current = onHydrateMounts;
  const baseline = useRef<readonly ExternalLibraryMount[]>([]);
  const lastRequested = useRef('');
  const canReplace = useRef(false);
  const awaitingLocal = useRef<string | null>(null);
  const [profileHydrated, setProfileHydrated] = useState(false);

  // Hydrate persisted mounts from <userData>/cli-profile.json before any profile
  // sync or notifyReady(). This recovers mounts when Chromium localStorage is
  // empty due to origin isolation (http:// vs file://) or multi-instance LevelDB
  // lock contention, and prevents cold-start [] from clobbering cli-profile.json.
  useEffect(() => {
    const control = window.aeonStageryAPI?.appControl;
    if (!control) return;
    let active = true;

    const hydrate = async () => {
      const result = await control.loadCliProfile?.().catch(() => undefined);
      if (!active) return;
      const currentLocal = mountsRef.current;
      const profile = result?.success ? result.externalMounts : [];
      const deleted = new Set(result?.deletedMountIds);
      const local = result?.explicitProfile ? [] : currentLocal.filter(mount => !deleted.has(mount.id));
      const merged = mergeExternalLibraryMounts(local, profile);
      const hydrateMounts = onHydrateMountsRef.current;
      const changed = mountsSignature(merged) !== mountsSignature(currentLocal);
      baseline.current = hydrateMounts ? merged : currentLocal;
      lastRequested.current = mountsSignature(baseline.current);
      canReplace.current = !!result?.success && (!changed || !!hydrateMounts);

      if (hydrateMounts && (changed || result?.explicitProfile)) {
        if (changed) awaitingLocal.current = mountsSignature(currentLocal);
        if (result?.explicitProfile) hydrateMounts(merged, true);
        else hydrateMounts(merged);
      }

      if (result?.success && (mountsSignature(merged) !== mountsSignature(profile)
        || (!result.exists && !result.explicitProfile))) {
        profileWrite.current = profileWrite.current.then(async () => {
          if (active) await control.syncCliProfile(merged);
        }).catch(() => {});
      }
      setProfileHydrated(true);
    };

    void hydrate();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const control = window.aeonStageryAPI?.appControl;
    if (!control || !profileHydrated) return;

    const currentSig = mountsSignature(mounts);
    if (currentSig === awaitingLocal.current) return;
    awaitingLocal.current = null;
    if (!canReplace.current || currentSig === lastRequested.current) return;

    lastRequested.current = currentSig;
    profileWrite.current = profileWrite.current.then(async () => {
      // A failed edit must remain part of the next diff.
      const result = await control.syncCliProfile(mounts, { replace: true, baseline: baseline.current });
      if (result.success) baseline.current = mounts;
    }).catch(() => {});
  }, [mounts, profileHydrated]);

  useEffect(() => {
    const electronAPI = window.aeonStageryAPI;
    const control = electronAPI?.appControl;
    if (!initialized || !profileHydrated || !control) return;
    const { adapters, services, stores } = context;
    const bridge = new AppControlRendererBridge({
      projectWorkspace: services.projectWorkspace,
      projectOpenWorkflow: services.projectOpenWorkflow,
      sceneFile: services.sceneFile,
      document: stores.document,
      playback: adapters.playback,
      live2D: adapters.character,
      exportAdapter: adapters.export,
      electronAPI,
    });
    const unsubscribe = control.onRequest(request => {
      void bridge.execute(request).then(response => control.sendResponse(response));
    });
    control.notifyReady();
    return () => {
      unsubscribe();
      bridge.cancel();
    };
  }, [context, initialized, profileHydrated]);
}
