import type { Env } from "../env";
import { errorResponse } from "../http/errors";
import { isSongId, LIBRARY_KEY, manifestKey, trackPrefix } from "../protocol/keys";
import { stableJson } from "../protocol/stable-json";
import { validateLibrary, type LibraryV1 } from "../protocol/validate";
import { isPreconditionFailure, type ObjectStore } from "../storage/object-store";
import { requireUpload } from "./auth";

const LIBRARY_UPDATE_ATTEMPTS = 8;
const DELETE_BATCH_LIMIT = 1000;
const CLEANUP_ITERATION_LIMIT = 1000;

class LibraryUpdateError extends Error {
  constructor(readonly code: "UNSUPPORTED_SCHEMA_MAJOR" | "INVALID_DOCUMENT" | "STORAGE_UNAVAILABLE") {
    super(code);
  }
}

export async function deleteTrack(request: Request, env: Env, store: ObjectStore, songId: string): Promise<Response> {
  const authenticated = await requireUpload(request, env, store);
  if (authenticated instanceof Response) return authenticated;
  if (!isSongId(songId)) return errorResponse("INVALID_OBJECT_PATH");

  try {
    await removeFromLibrary(store, songId);
    await removeTrackObjects(store, songId);
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error instanceof LibraryUpdateError ? error.code : "STORAGE_UNAVAILABLE");
  }
}

export async function removeFromLibrary(store: ObjectStore, songId: string): Promise<void> {
  for (let attempt = 0; attempt < LIBRARY_UPDATE_ATTEMPTS; attempt += 1) {
    let snapshot;
    try { snapshot = await store.get(LIBRARY_KEY); }
    catch { throw new LibraryUpdateError("STORAGE_UNAVAILABLE"); }
    if (snapshot === null) return;
    if (isPreconditionFailure(snapshot)) throw new LibraryUpdateError("STORAGE_UNAVAILABLE");

    let text: string;
    try { text = await new Response(snapshot.body).text(); }
    catch { throw new LibraryUpdateError("STORAGE_UNAVAILABLE"); }
    let parsed: unknown;
    try { parsed = JSON.parse(text); }
    catch { throw new LibraryUpdateError("INVALID_DOCUMENT"); }
    const validation = validateLibrary(parsed);
    if (!validation.ok) {
      throw new LibraryUpdateError(validation.code === "UNSUPPORTED_SCHEMA_MAJOR" ? "UNSUPPORTED_SCHEMA_MAJOR" : "INVALID_DOCUMENT");
    }
    const library = validation.value!;
    if (!library.songs.some((song) => song.song_id === songId)) return;
    const updated: LibraryV1 = {
      ...library,
      updated_at: new Date().toISOString(),
      songs: library.songs.filter((song) => song.song_id !== songId),
    };
    let result;
    try {
      result = await store.put(LIBRARY_KEY, stableJson(updated), {
        contentType: "application/json; charset=utf-8",
        onlyIf: { etagMatches: snapshot.etag },
      });
    } catch { throw new LibraryUpdateError("STORAGE_UNAVAILABLE"); }
    if (!isPreconditionFailure(result)) return;
  }
  throw new LibraryUpdateError("STORAGE_UNAVAILABLE");
}

export async function removeTrackObjects(store: ObjectStore, songId: string): Promise<void> {
  const prefix = trackPrefix(songId);
  const manifest = manifestKey(songId);
  if (prefix === undefined || manifest === undefined) throw new LibraryUpdateError("STORAGE_UNAVAILABLE");

  for (let iteration = 0; iteration < CLEANUP_ITERATION_LIMIT; iteration += 1) {
    const firstPage = await store.list(prefix);
    let nonManifest = firstPage.keys.filter((key) => key !== manifest);

    // A small page can contain only the manifest while later objects still exist.
    // Read at most one continuation page, then restart from the beginning after deletion.
    if (nonManifest.length === 0 && firstPage.cursor !== undefined) {
      const nextPage = await store.list(prefix, firstPage.cursor);
      nonManifest = nextPage.keys.filter((key) => key !== manifest);
      if (nonManifest.length === 0) throw new LibraryUpdateError("STORAGE_UNAVAILABLE");
    }

    if (nonManifest.length > 0) {
      for (let offset = 0; offset < nonManifest.length; offset += DELETE_BATCH_LIMIT) {
        await store.delete(nonManifest.slice(offset, offset + DELETE_BATCH_LIMIT));
      }
      continue;
    }

    if (firstPage.keys.includes(manifest)) {
      await store.delete([manifest]);
      const remaining = await store.list(prefix);
      if (remaining.keys.length !== 0 || remaining.cursor !== undefined) throw new LibraryUpdateError("STORAGE_UNAVAILABLE");
    }
    return;
  }

  throw new LibraryUpdateError("STORAGE_UNAVAILABLE");
}
