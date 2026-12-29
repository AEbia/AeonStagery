import { useEffect, useRef } from 'react';
import type { ExternalLibraryMount } from '../../api/types/project';
import type { BootstrapContext } from '../../engine/Bootstrapper';
import { AppControlRendererBridge } from '../../services/app-control/AppControlRendererBridge';

export function useAppControlBridge(
  context: BootstrapContext,
  initialized: boolean,
  mounts: readonly ExternalLibraryMount[],
): void {
  // Serialize profile writes so a slow earlier update cannot replace newer mounts.
  const profileWrite = useRef(Promise.resolve());
  useEffect(() => {
    const control = window.aeonStageryAPI?.appControl;
    if (!control) return;
    let current = true;
    profileWrite.current = profileWrite.current.then(async () => {
      if (current) await control.syncCliProfile(mounts);
    }).catch(() => {});
    return () => { current = false; };
  }, [mounts]);

  useEffect(() => {
    const electronAPI = window.aeonStageryAPI;
    const control = electronAPI?.appControl;
    if (!initialized || !control) return;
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
  }, [context, initialized]);
}
