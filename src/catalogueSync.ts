import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from './firebase';

export const CATALOGUE_COLLECTION = 'catalogueTracks';
export const ADMINS_COLLECTION = 'admins';
export const BOOTSTRAP_ADMIN_EMAIL = 'gaomolefe016@gmail.com';

// Verbatim limits & patterns from firebase-blueprint.json
const TITLE_MAX = 140;
const ARTIST_MAX = 90;
const GENRE_MAX = 60;
const ALBUM_MAX = 90;
const FORMAT_MAX = 24;
const URL_MAX = 2048;
const SOURCE_MAX = 120;
const DURATION_MAX = 32;
const UID_MAX = 128;
const YEAR_PATTERN = /^(|(19[5-9]|20[0-3])[0-9])$/;
const ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const ALLOWED_ORIGINS = new Set(['admin_extracted', 'csv', 'stream']);

export interface IncomingTrackPayload {
  id?: string;
  title?: string;
  artist?: string;
  genre?: string;
  releaseYear?: string;
  album?: string;
  format?: string;
  audioUrl?: string;
  url?: string;
  linkUrl?: string;
  externalUrl?: string;
  source?: string;
  albumArtUrl?: string | null;
  duration?: string;
  playable?: boolean;
  hasAudio?: boolean;
  origin?: string;
}

export interface CloudCatalogueTrack {
  id: string;
  title: string;
  artist: string;
  genre: string;
  releaseYear: string;
  album: string;
  format: string;
  audioUrl: string;
  linkUrl: string;
  source: string;
  albumArtUrl: string;
  duration: string;
  playable: boolean;
  isPublic: boolean;
  origin: 'admin_extracted' | 'csv' | 'stream';
  createdByUid: string;
  addedAt: string;
}

export interface PublishResult {
  ok: boolean;
  published: number;
  updated: number;
  skipped: number;
  error?: string;
}

function clampStr(val: unknown, maxLen: number, fallback = ''): string {
  const s = String(val ?? '').trim();
  return (s || fallback).slice(0, maxLen);
}

function sanitizeHttpUrl(val: unknown): string {
  const s = String(val ?? '').trim();
  if (!s || s.length > URL_MAX) return '';
  if (!/^https?:\/\/.+/i.test(s)) return '';
  return s;
}

function normalizeYear(val: unknown): string {
  const s = String(val ?? '').trim();
  if (YEAR_PATTERN.test(s)) return s;
  const m = s.match(/\b(19[5-9]\d|20[0-3]\d)\b/);
  return m && YEAR_PATTERN.test(m[1]) ? m[1] : '';
}

function normalizeOrigin(val: unknown): 'admin_extracted' | 'csv' | 'stream' {
  const s = String(val ?? '').trim();
  if (ALLOWED_ORIGINS.has(s)) {
    return s as 'admin_extracted' | 'csv' | 'stream';
  }
  return 'admin_extracted';
}

function fnv1aHex(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function buildCatalogueTrackId(track: {
  audioUrl: string;
  linkUrl: string;
  title: string;
}): string {
  const key = track.audioUrl
    ? `audio:${track.audioUrl.toLowerCase()}`
    : `link:${track.linkUrl.toLowerCase()}::${track.title.toLowerCase()}`;
  return `trk_${fnv1aHex(key, 0x811c9dc5)}${fnv1aHex(key, 0x9e3779b9)}`;
}

export function sanitizeTrackForCloud(raw: IncomingTrackPayload): Omit<
  CloudCatalogueTrack,
  'id' | 'createdByUid' | 'addedAt'
> | null {
  const title = clampStr(raw.title, TITLE_MAX);
  if (!title) return null;

  const audioUrl = sanitizeHttpUrl(raw.audioUrl ?? raw.url);
  const rawLink = sanitizeHttpUrl(raw.linkUrl ?? raw.externalUrl);
  const linkUrl = rawLink || audioUrl;
  if (!audioUrl && !linkUrl) return null;

  const playable = Boolean(audioUrl) && (raw.playable !== false && raw.hasAudio !== false);
  const albumArtUrl = sanitizeHttpUrl(raw.albumArtUrl);

  return {
    title,
    artist: clampStr(raw.artist, ARTIST_MAX, 'Unknown Artist'),
    genre: clampStr(raw.genre, GENRE_MAX, 'General'),
    releaseYear: normalizeYear(raw.releaseYear),
    album: clampStr(raw.album, ALBUM_MAX),
    format: clampStr(raw.format, FORMAT_MAX, playable ? 'AUDIO' : 'RELEASE').toUpperCase(),
    audioUrl: playable ? audioUrl : '',
    linkUrl,
    source: clampStr(raw.source, SOURCE_MAX, 'Google Search'),
    albumArtUrl,
    duration: clampStr(raw.duration, DURATION_MAX, playable ? 'Stream' : 'Link'),
    playable,
    isPublic: true,
    origin: normalizeOrigin(raw.origin),
  };
}

export async function isCloudAdminUser(user: User | null): Promise<boolean> {
  if (!user || !user.emailVerified) return false;
  if ((user.email || '').toLowerCase() === BOOTSTRAP_ADMIN_EMAIL) {
    return true;
  }
  const path = `${ADMINS_COLLECTION}/${user.uid}`;
  try {
    const snap = await getDoc(doc(db, ADMINS_COLLECTION, user.uid));
    return snap.exists();
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export function subscribeSharedCatalogue(
  onTracks: (tracks: CloudCatalogueTrack[]) => void,
  onError: (message: string) => void
): () => void {
  const q = query(
    collection(db, CATALOGUE_COLLECTION),
    where('isPublic', '==', true),
    limit(100)
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const tracks: CloudCatalogueTrack[] = [];
      snapshot.forEach((docSnap) => {
        const d = docSnap.data();
        const createdTs = d.createdAt instanceof Timestamp ? d.createdAt.toDate() : null;
        tracks.push({
          id: docSnap.id,
          title: String(d.title || 'Untitled'),
          artist: String(d.artist || 'Unknown Artist'),
          genre: String(d.genre || 'General'),
          releaseYear: String(d.releaseYear || ''),
          album: String(d.album || ''),
          format: String(d.format || 'AUDIO'),
          audioUrl: String(d.audioUrl || ''),
          linkUrl: String(d.linkUrl || ''),
          source: String(d.source || 'Google Search'),
          albumArtUrl: String(d.albumArtUrl || ''),
          duration: String(d.duration || (d.playable ? 'Stream' : 'Link')),
          playable: Boolean(d.playable && d.audioUrl),
          isPublic: Boolean(d.isPublic),
          origin: normalizeOrigin(d.origin),
          createdByUid: String(d.createdByUid || ''),
          addedAt: createdTs ? createdTs.toISOString() : new Date().toISOString(),
        });
      });
      tracks.sort((a, b) => (Date.parse(b.addedAt) || 0) - (Date.parse(a.addedAt) || 0));
      onTracks(tracks);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Unable to sync shared catalogue.';
      onError(msg);
      try {
        handleFirestoreError(error, OperationType.LIST, CATALOGUE_COLLECTION);
      } catch {
        // Error logged via structured handler; keep UI alive for local playback
      }
    }
  );
}

export async function publishTracksToCloud(
  rawTracks: IncomingTrackPayload[],
  user: User,
  existingById: Map<string, CloudCatalogueTrack>
): Promise<PublishResult> {
  if (!user || !ID_PATTERN.test(user.uid) || user.uid.length > UID_MAX) {
    return {
      ok: false,
      published: 0,
      updated: 0,
      skipped: 0,
      error: 'Sign in with a verified admin Google account to publish releases.',
    };
  }

  let published = 0;
  let updated = 0;
  let skipped = 0;
  const seenIds = new Set<string>();
  const batch = Array.isArray(rawTracks) ? rawTracks.slice(0, 60) : [];

  for (const raw of batch) {
    const clean = sanitizeTrackForCloud(raw);
    if (!clean) {
      skipped += 1;
      continue;
    }
    const trackId = buildCatalogueTrackId(clean);
    if (!ID_PATTERN.test(trackId) || seenIds.has(trackId)) {
      skipped += 1;
      continue;
    }
    seenIds.add(trackId);

    const existing = existingById.get(trackId);
    const docRef = doc(db, CATALOGUE_COLLECTION, trackId);
    const docPath = `${CATALOGUE_COLLECTION}/${trackId}`;

    if (existing) {
      const needsUpgrade =
        (!existing.playable && clean.playable) ||
        (!existing.albumArtUrl && Boolean(clean.albumArtUrl)) ||
        (existing.genre === 'General' && clean.genre !== 'General') ||
        (!existing.releaseYear && Boolean(clean.releaseYear));
      if (!needsUpgrade) {
        skipped += 1;
        continue;
      }
      try {
        await updateDoc(docRef, {
          title: clean.title,
          artist: clean.artist,
          genre: clean.genre,
          releaseYear: clean.releaseYear,
          album: clean.album,
          format: clean.format,
          audioUrl: clean.audioUrl,
          linkUrl: clean.linkUrl,
          source: clean.source,
          albumArtUrl: clean.albumArtUrl,
          duration: clean.duration,
          playable: clean.playable,
          isPublic: clean.isPublic,
          origin: clean.origin,
          updatedAt: serverTimestamp(),
        });
        updated += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Cloud update failed.';
        try {
          handleFirestoreError(error, OperationType.UPDATE, docPath);
        } catch {
          return { ok: false, published, updated, skipped, error: message };
        }
      }
      continue;
    }

    try {
      await setDoc(docRef, {
        ...clean,
        createdByUid: user.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      published += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Cloud publish failed.';
      try {
        handleFirestoreError(error, OperationType.CREATE, docPath);
      } catch {
        return { ok: false, published, updated, skipped, error: message };
      }
    }
  }

  return { ok: true, published, updated, skipped };
}

export async function deleteCloudTrack(trackId: string): Promise<void> {
  if (!ID_PATTERN.test(trackId) || trackId.length > 128) return;
  const docPath = `${CATALOGUE_COLLECTION}/${trackId}`;
  try {
    await deleteDoc(doc(db, CATALOGUE_COLLECTION, trackId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, docPath);
  }
}
