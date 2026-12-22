/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import {
  deleteCloudTrack,
  isCloudAdminUser,
  publishTracksToCloud,
  subscribeSharedCatalogue,
  type CloudCatalogueTrack,
  type IncomingTrackPayload,
} from './catalogueSync';
import { ErrorBoundary } from './ErrorBoundary';
import { auth, googleProvider } from './firebase';

function PlayerShell() {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const cloudTracksRef = useRef<CloudCatalogueTrack[]>([]);
  const cloudMapRef = useRef<Map<string, CloudCatalogueTrack>>(new Map());
  const userRef = useRef<User | null>(null);
  const isAdminRef = useRef<boolean>(false);
  const authReadyRef = useRef<boolean>(false);
  const statusTextRef = useRef<string>('');

  const [, setReadyTick] = useState(0);

  const postToIframe = useCallback((payload: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(payload, window.location.origin);
  }, []);

  const pushCloudState = useCallback(
    (overrideStatus?: string) => {
      if (typeof overrideStatus === 'string') {
        statusTextRef.current = overrideStatus;
      }
      const u = userRef.current;
      postToIframe({
        type: 'HNH_CLOUD_STATE',
        authReady: authReadyRef.current,
        signedIn: Boolean(u),
        isAdmin: isAdminRef.current,
        displayName: u?.displayName || u?.email || '',
        email: u?.email || '',
        syncedCount: cloudTracksRef.current.length,
        status: statusTextRef.current,
      });
    },
    [postToIframe]
  );

  const pushCloudCatalogue = useCallback(() => {
    postToIframe({
      type: 'HNH_CLOUD_CATALOGUE',
      tracks: cloudTracksRef.current,
    });
  }, [postToIframe]);

  useEffect(() => {
    const syncAppHeight = () => {
      const vv = window.visualViewport;
      const isUnzoomed = !vv || !vv.scale || Math.abs(vv.scale - 1) < 0.05;
      const height = Math.round(isUnzoomed && vv && vv.height ? vv.height : window.innerHeight);
      if (height > 0) {
        document.documentElement.style.setProperty('--app-height', `${height}px`);
      }
    };

    const preventGesture = (e: Event) => {
      e.preventDefault();
    };
    const preventPinchTouch = (e: TouchEvent) => {
      if (e.touches && e.touches.length > 1) {
        e.preventDefault();
      }
    };
    const preventWheelZoom = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
      }
    };
    const preventKeyZoom = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && ['+', '=', '-', '_', '0'].includes(e.key)) {
        e.preventDefault();
      }
    };

    syncAppHeight();
    window.addEventListener('resize', syncAppHeight);
    window.addEventListener('orientationchange', syncAppHeight);
    window.visualViewport?.addEventListener('resize', syncAppHeight);
    document.addEventListener('gesturestart', preventGesture, { passive: false });
    document.addEventListener('gesturechange', preventGesture, { passive: false });
    document.addEventListener('gestureend', preventGesture, { passive: false });
    document.addEventListener('touchmove', preventPinchTouch, { passive: false });
    window.addEventListener('wheel', preventWheelZoom, { passive: false });
    window.addEventListener('keydown', preventKeyZoom);

    return () => {
      window.removeEventListener('resize', syncAppHeight);
      window.removeEventListener('orientationchange', syncAppHeight);
      window.visualViewport?.removeEventListener('resize', syncAppHeight);
      document.removeEventListener('gesturestart', preventGesture);
      document.removeEventListener('gesturechange', preventGesture);
      document.removeEventListener('gestureend', preventGesture);
      document.removeEventListener('touchmove', preventPinchTouch);
      window.removeEventListener('wheel', preventWheelZoom);
      window.removeEventListener('keydown', preventKeyZoom);
    };
  }, []);

  useEffect(() => {
    let active = true;
    const unsubscribeAuth = onAuthStateChanged(auth, async (nextUser) => {
      userRef.current = nextUser;
      authReadyRef.current = true;
      let admin = false;
      if (nextUser) {
        try {
          admin = await isCloudAdminUser(nextUser);
        } catch {
          admin = false;
        }
      }
      if (!active) return;
      isAdminRef.current = admin;
      pushCloudState(
        nextUser
          ? admin
            ? 'Cloud Admin connected — releases publish automatically.'
            : 'Signed in as listener (read-only shared catalogue).'
          : 'Viewing shared catalogue.'
      );
      setReadyTick((n) => n + 1);
    });

    const unsubscribeCatalogue = subscribeSharedCatalogue(
      (tracks) => {
        if (!active) return;
        cloudTracksRef.current = tracks;
        cloudMapRef.current = new Map(tracks.map((t) => [t.id, t]));
        pushCloudCatalogue();
        pushCloudState();
      },
      (errMessage) => {
        if (!active) return;
        pushCloudState(`Cloud sync unavailable: ${errMessage}`);
      }
    );

    return () => {
      active = false;
      unsubscribeAuth();
      unsubscribeCatalogue();
    };
  }, [pushCloudCatalogue, pushCloudState]);

  useEffect(() => {
    const onMessage = async (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data.type !== 'string') return;

      if (data.type === 'HNH_IFRAME_READY') {
        pushCloudState();
        pushCloudCatalogue();
        return;
      }

      if (data.type === 'HNH_CLOUD_SIGN_IN') {
        try {
          await signInWithPopup(auth, googleProvider);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Google Sign-In failed.';
          pushCloudState(message);
          postToIframe({ type: 'HNH_CLOUD_PUBLISH_RESULT', ok: false, published: 0, updated: 0, skipped: 0, error: message });
        }
        return;
      }

      if (data.type === 'HNH_CLOUD_SIGN_OUT') {
        try {
          await signOut(auth);
        } catch (err) {
          pushCloudState(err instanceof Error ? err.message : 'Sign-out failed.');
        }
        return;
      }

      if (data.type === 'HNH_CLOUD_PUBLISH_TRACKS') {
        const user = userRef.current;
        if (!user || !isAdminRef.current) {
          postToIframe({
            type: 'HNH_CLOUD_PUBLISH_RESULT',
            ok: false,
            published: 0,
            updated: 0,
            skipped: 0,
            error: user
              ? 'This Google account is not authorized to publish to the shared catalogue.'
              : 'Sign in with your admin Google account to publish releases for all users.',
          });
          return;
        }
        const rawTracks = Array.isArray(data.tracks) ? (data.tracks as IncomingTrackPayload[]) : [];
        const result = await publishTracksToCloud(rawTracks, user, cloudMapRef.current);
        postToIframe({
          type: 'HNH_CLOUD_PUBLISH_RESULT',
          ...result,
          source: typeof data.source === 'string' ? data.source : 'auto',
        });
        return;
      }

      if (data.type === 'HNH_CLOUD_DELETE_TRACK') {
        if (!userRef.current || !isAdminRef.current) return;
        const trackId = typeof data.trackId === 'string' ? data.trackId : '';
        if (trackId) {
          try {
            await deleteCloudTrack(trackId);
          } catch (err) {
            pushCloudState(err instanceof Error ? err.message : 'Delete failed.');
          }
        }
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [postToIframe, pushCloudCatalogue, pushCloudState]);

  return (
    <main className="fixed inset-0 w-full h-full overflow-hidden bg-[#0b0914]">
      <iframe
        ref={iframeRef}
        src="/assets/aistudio/Fix_and_Restore_Every_Item_in_Player_214c71a6.html?v=1.3.0"
        title="GlassKit Audio Player"
        allow="autoplay; microphone; display-capture"
        scrolling="no"
        onLoad={() => {
          pushCloudState();
          pushCloudCatalogue();
        }}
        className="w-full h-full border-0 block"
      />
    </main>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <PlayerShell />
    </ErrorBoundary>
  );
}
