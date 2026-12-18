import { google } from 'googleapis';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { PhotoMetadata, EventStats } from '@/types';

const MOCK_STORAGE_DIR = path.join(process.cwd(), '.local-drive-storage');

export function isDriveConfigured(): boolean {
  return Boolean(
    process.env.GOOGLE_CLIENT_ID &&
    process.env.GOOGLE_CLIENT_SECRET &&
    process.env.GOOGLE_REFRESH_TOKEN &&
    process.env.GOOGLE_REFRESH_TOKEN !== 'mock'
  );
}

export function getOAuth2Client() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = process.env.GOOGLE_REDIRECT_URI || `${process.env.APP_URL || 'http://localhost:3000'}/api/auth/google/callback`;

  const oauth2Client = new google.auth.OAuth2(clientId, clientSecret, redirectUri);

  if (process.env.GOOGLE_REFRESH_TOKEN && process.env.GOOGLE_REFRESH_TOKEN !== 'mock') {
    oauth2Client.setCredentials({
      refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
    });
  }

  return oauth2Client;
}

export function getDriveClient() {
  const oauth2Client = getOAuth2Client();
  return google.drive({ version: 'v3', auth: oauth2Client });
}

// Ensure mock storage directory exists
function ensureMockFolder(folderId: string): string {
  const folderPath = path.join(MOCK_STORAGE_DIR, folderId);
  try {
    if (!fs.existsSync(folderPath)) {
      fs.mkdirSync(folderPath, { recursive: true });
    }
  } catch {
    // Gracefully ignore read-only serverless filesystem on Vercel
  }
  return folderPath;
}

function getMockMetaFile(folderId: string): string {
  return path.join(ensureMockFolder(folderId), '_meta.json');
}

function getMockFiles(folderId: string): Array<PhotoMetadata & { trashed?: boolean; mimeType?: string }> {
  try {
    const metaFile = getMockMetaFile(folderId);
    if (!fs.existsSync(metaFile)) return [];
    return JSON.parse(fs.readFileSync(metaFile, 'utf-8'));
  } catch {
    return [];
  }
}

function saveMockFiles(folderId: string, files: any[]): void {
  const metaFile = getMockMetaFile(folderId);
  fs.writeFileSync(metaFile, JSON.stringify(files, null, 2), 'utf-8');
}

const folderCache = new Map<string, string>();

/**
 * Resolves a real Google Drive folder ID for an event.
 * If the event has a mock ID, searches Google Drive for the existing event folder or creates one.
 */
export async function getEventDriveFolderId(
  folderId: string,
  eventName: string,
  slug?: string
): Promise<string> {
  if (!isDriveConfigured()) {
    return folderId;
  }

  if (folderId && !folderId.startsWith('mock-')) {
    return folderId;
  }

  const cacheKey = (eventName || slug || 'wedding').toLowerCase().trim();
  if (folderCache.has(cacheKey)) {
    return folderCache.get(cacheKey)!;
  }

  const drive = getDriveClient();

  // Search for an existing folder matching this event in Google Drive
  try {
    const query = `(name contains 'Wedding' or name contains 'MemoryShare') and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
    const res = await drive.files.list({
      q: query,
      fields: 'files(id, name)',
      pageSize: 20,
    });

    const files = res.data.files || [];
    for (const f of files) {
      const lower = f.name?.toLowerCase() || '';
      if (
        lower.includes(cacheKey) ||
        (slug && lower.includes(slug.toLowerCase())) ||
        (cacheKey.includes('noel') && lower.includes('noel'))
      ) {
        folderCache.set(cacheKey, f.id!);
        return f.id!;
      }
    }
  } catch (err: any) {
    console.warn('Error querying existing Drive folder:', err.message);
  }

  // If not found, create the real folder
  try {
    const newId = await createDriveFolder(`MemoryShare - ${eventName}`);
    folderCache.set(cacheKey, newId);
    return newId;
  } catch (createErr) {
    console.error('Failed to create Drive folder:', createErr);
    return folderId;
  }
}

/**
 * Creates a folder in Google Drive (or mock directory).
 */
export async function createDriveFolder(folderName: string): Promise<string> {
  if (!isDriveConfigured()) {
    const mockId = `mock-folder-${Date.now()}`;
    ensureMockFolder(mockId);
    return mockId;
  }

  const drive = getDriveClient();
  const res = await drive.files.create({
    requestBody: {
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
      description: 'MemoryShare Event Folder',
    },
    fields: 'id',
  });

  if (!res.data.id) {
    throw new Error('Failed to create Google Drive folder: No folder ID returned.');
  }

  return res.data.id;
}

/**
 * Initiates a Google Drive Resumable Upload Session URL.
 * Returns the resumable upload URL which the client can directly PUT file data to.
 */
export async function createResumableUploadSession(
  folderId: string,
  fileName: string,
  mimeType: string,
  uploaderName: string,
  slug: string,
  fileSize: number
): Promise<{ uploadUrl: string; mode: 'resumable' | 'direct' }> {
  if (!isDriveConfigured()) {
    // Return direct server route in mock mode
    return {
      uploadUrl: `/api/upload?folderId=${encodeURIComponent(folderId)}&fileName=${encodeURIComponent(fileName)}&uploaderName=${encodeURIComponent(uploaderName)}&slug=${encodeURIComponent(slug)}`,
      mode: 'direct',
    };
  }

  // If this event was using a mock folder ID, auto-create a real Google Drive folder now
  if (folderId.startsWith('mock-')) {
    try {
      folderId = await createDriveFolder(`Wedding - ${slug}`);
    } catch (e) {
      console.warn('Auto-create folder error:', e);
    }
  }

  const oauth2Client = getOAuth2Client();
  const tokenResponse = await oauth2Client.getAccessToken();
  const accessToken = tokenResponse.token;

  if (!accessToken) {
    throw new Error('Failed to obtain Google Drive access token from refresh token.');
  }

  // Request resumable upload session from Google Drive API
  const metadata = {
    name: fileName,
    parents: [folderId],
    description: `Uploaded by ${uploaderName} via MemoryShare`,
    properties: {
      uploaderName: uploaderName || 'Guest',
      slug: slug,
    },
  };

  const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType,
      'X-Upload-Content-Length': fileSize.toString(),
    },
    body: JSON.stringify(metadata),
  });

  if (!response.ok) {
    const errText = await response.text();
    console.error('Drive resumable session error:', response.status, errText);
    throw new Error(`Google Drive API error (${response.status}): ${errText}`);
  }

  const uploadUrl = response.headers.get('location');
  if (!uploadUrl) {
    throw new Error('Google Drive did not return a resumable session Location header.');
  }

  return { uploadUrl, mode: 'resumable' };
}

/**
 * Server-side upload stream fallback.
 */
export async function uploadFileStream(
  folderId: string,
  fileName: string,
  mimeType: string,
  buffer: Buffer,
  uploaderName: string,
  slug: string
): Promise<PhotoMetadata> {
  if (!isDriveConfigured()) {
    ensureMockFolder(folderId);
    const id = `mock-photo-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const filePath = path.join(ensureMockFolder(folderId), `${id}_${fileName}`);
    fs.writeFileSync(filePath, buffer);

    const newPhoto: PhotoMetadata & { trashed?: boolean; mimeType?: string } = {
      id,
      name: fileName,
      createdTime: new Date().toISOString(),
      size: buffer.length,
      thumbnailUrl: `/api/photo/${id}/thumb`,
      fullUrl: `/api/photo/${id}/full`,
      uploaderName: uploaderName || 'Guest',
      slug,
      trashed: false,
      mimeType,
    };

    const files = getMockFiles(folderId);
    files.unshift(newPhoto);
    saveMockFiles(folderId, files);

    return newPhoto;
  }

  // Auto-upgrade mock folder ID to real Google Drive folder
  if (folderId.startsWith('mock-')) {
    try {
      folderId = await createDriveFolder(`Wedding - ${slug}`);
    } catch (e) {
      console.warn('Auto-create folder error in stream:', e);
    }
  }

  const drive = getDriveClient();
  const stream = new Readable();
  stream.push(buffer);
  stream.push(null);

  const res = await drive.files.create({
    requestBody: {
      name: fileName,
      parents: [folderId],
      description: `Uploaded by ${uploaderName} via MemoryShare`,
      properties: {
        uploaderName: uploaderName || 'Guest',
        slug: slug,
      },
    },
    media: {
      mimeType: mimeType,
      body: stream,
    },
    fields: 'id, name, createdTime, size, mimeType',
  });

  const file = res.data;
  return {
    id: file.id || '',
    name: file.name || fileName,
    createdTime: file.createdTime || new Date().toISOString(),
    size: Number(file.size || buffer.length),
    thumbnailUrl: `/api/photo/${file.id}/thumb`,
    fullUrl: `/api/photo/${file.id}/full`,
    uploaderName: uploaderName || 'Guest',
    slug,
  };
}

/**
 * Lists photos in an event folder.
 */
export async function listFolderPhotos(
  folderId: string,
  slug: string,
  pageSize: number = 24,
  pageToken?: string
): Promise<{ photos: PhotoMetadata[]; nextPageToken?: string }> {
  if (!isDriveConfigured()) {
    const all = getMockFiles(folderId).filter((f) => !f.trashed);
    const start = pageToken ? parseInt(pageToken, 10) : 0;
    const paged = all.slice(start, start + pageSize);
    const nextToken = start + pageSize < all.length ? String(start + pageSize) : undefined;
    return { photos: paged, nextPageToken: nextToken };
  }

  const drive = getDriveClient();
  const query = `'${folderId}' in parents and trashed = false and mimeType contains 'image/'`;

  try {
    const res = await drive.files.list({
      q: query,
      pageSize: pageSize,
      pageToken: pageToken || undefined,
      orderBy: 'createdTime desc',
      fields: 'nextPageToken, files(id, name, createdTime, size, mimeType, thumbnailLink, properties, description)',
    });

    const files = res.data.files || [];
    const photos: PhotoMetadata[] = files.map((file) => {
      let uploader = file.properties?.uploaderName;
      if (!uploader && file.description) {
        const match = file.description.match(/Uploaded by (.*?) via/);
        if (match) uploader = match[1];
      }
      if (!uploader && file.name) {
        const parts = file.name.split('_');
        if (parts.length >= 3) {
          uploader = parts[1];
        }
      }

      return {
        id: file.id || '',
        name: file.name || 'Photo',
        createdTime: file.createdTime || new Date().toISOString(),
        size: Number(file.size || 0),
        thumbnailUrl: `/api/photo/${file.id}/thumb`,
        fullUrl: `/api/photo/${file.id}/full`,
        uploaderName: uploader || 'Guest',
        slug,
      };
    });

    return {
      photos,
      nextPageToken: res.data.nextPageToken || undefined,
    };
  } catch (err: any) {
    console.warn(`Drive folder ${folderId} inaccessible or not found, returning empty photos list:`, err.message);
    return { photos: [] };
  }
}

/**
 * Verifies that a fileId belongs to the specified event folder.
 */
export async function verifyFileBelongsToFolder(fileId: string, folderId: string): Promise<boolean> {
  if (!isDriveConfigured()) {
    const files = getMockFiles(folderId);
    return files.some((f) => f.id === fileId);
  }

  try {
    const drive = getDriveClient();
    const res = await drive.files.get({
      fileId: fileId,
      fields: 'parents, trashed',
    });

    if (res.data.trashed) return false;
    const parents = res.data.parents || [];
    return parents.includes(folderId);
  } catch (err) {
    console.error('Error verifying file folder ownership:', err);
    return false;
  }
}

/**
 * Get photo stream from Google Drive or mock store.
 */
export async function getPhotoStream(
  fileId: string,
  folderId?: string
): Promise<{ stream: Readable; mimeType: string; size?: number; name: string }> {
  if (!isDriveConfigured()) {
    if (!folderId) {
      // search in all mock folders
      if (fs.existsSync(MOCK_STORAGE_DIR)) {
        const folders = fs.readdirSync(MOCK_STORAGE_DIR);
        for (const f of folders) {
          const files = getMockFiles(f);
          const found = files.find((p) => p.id === fileId);
          if (found) {
            folderId = f;
            break;
          }
        }
      }
    }

    if (!folderId) {
      throw new Error('Photo not found');
    }

    const folderPath = path.join(MOCK_STORAGE_DIR, folderId);
    const entries = fs.readdirSync(folderPath);
    const targetFile = entries.find((e) => e.startsWith(`${fileId}_`));

    if (!targetFile) {
      throw new Error('Photo file not found on disk');
    }

    const filePath = path.join(folderPath, targetFile);
    const stat = fs.statSync(filePath);
    const stream = fs.createReadStream(filePath);
    return {
      stream,
      mimeType: 'image/jpeg',
      size: stat.size,
      name: targetFile.replace(`${fileId}_`, ''),
    };
  }

  const drive = getDriveClient();

  // Get metadata first
  const metaRes = await drive.files.get({
    fileId: fileId,
    fields: 'id, name, mimeType, size',
  });

  const mediaRes = await drive.files.get(
    { fileId: fileId, alt: 'media' },
    { responseType: 'stream' }
  );

  return {
    stream: mediaRes.data as unknown as Readable,
    mimeType: metaRes.data.mimeType || 'image/jpeg',
    size: metaRes.data.size ? Number(metaRes.data.size) : undefined,
    name: metaRes.data.name || 'photo.jpg',
  };
}

/**
 * Fetches a lightweight resized thumbnail (~25-60KB) from Google Drive's thumbnailLink,
 * falling back to the full stream only if Drive hasn't generated a thumbnail yet.
 */
export async function getPhotoThumbnail(
  fileId: string,
  folderId?: string
): Promise<{
  data?: ArrayBuffer;
  stream?: Readable;
  mimeType: string;
  size?: number;
  isThumbnail: boolean;
}> {
  if (!isDriveConfigured()) {
    const full = await getPhotoStream(fileId, folderId);
    return {
      stream: full.stream,
      mimeType: full.mimeType,
      size: full.size,
      isThumbnail: true,
    };
  }

  const drive = getDriveClient();
  const metaRes = await drive.files.get({
    fileId,
    fields: 'id, name, mimeType, size, thumbnailLink',
  });

  const rawThumbLink = metaRes.data.thumbnailLink;
  if (rawThumbLink) {
    // Request a crisp 600px thumbnail (~25-60KB) instead of the full 1-2MB photo
    const sizedThumbUrl = rawThumbLink.replace(/=s\d+(?:-[a-z0-9]+)?/i, '=s600');
    const candidateUrls =
      sizedThumbUrl !== rawThumbLink ? [sizedThumbUrl, rawThumbLink] : [rawThumbLink];

    try {
      const oauth2Client = getOAuth2Client();
      const tokenResponse = await oauth2Client.getAccessToken();
      const accessToken = tokenResponse.token;

      for (const candidateUrl of candidateUrls) {
        let thumbRes: Response | null = null;
        if (accessToken) {
          thumbRes = await fetch(candidateUrl, {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
        }
        if (!thumbRes || !thumbRes.ok) {
          thumbRes = await fetch(candidateUrl);
        }
        if (thumbRes.ok) {
          const data = await thumbRes.arrayBuffer();
          if (data.byteLength > 0) {
            return {
              data,
              mimeType: thumbRes.headers.get('content-type') || 'image/jpeg',
              size: data.byteLength,
              isThumbnail: true,
            };
          }
        }
      }
    } catch (thumbErr) {
      console.warn(`Thumbnail fetch failed for ${fileId}, falling back to full stream:`, thumbErr);
    }
  }

  // Fallback for brand-new uploads where Drive hasn't generated a thumbnail yet
  const mediaRes = await drive.files.get(
    { fileId, alt: 'media' },
    { responseType: 'stream' }
  );

  return {
    stream: mediaRes.data as unknown as Readable,
    mimeType: metaRes.data.mimeType || 'image/jpeg',
    size: metaRes.data.size ? Number(metaRes.data.size) : undefined,
    isThumbnail: false,
  };
}

/**
 * Soft deletes (moves to trash) a photo.
 */
export async function trashPhoto(fileId: string, folderId?: string): Promise<boolean> {
  if (!isDriveConfigured()) {
    if (folderId) {
      const files = getMockFiles(folderId);
      const target = files.find((f) => f.id === fileId);
      if (target) {
        target.trashed = true;
        saveMockFiles(folderId, files);
        return true;
      }
    }
    return false;
  }

  const drive = getDriveClient();
  await drive.files.update({
    fileId: fileId,
    requestBody: {
      trashed: true,
    },
  });

  return true;
}

/**
 * Gets stats (count and total size) for an event folder.
 */
export async function getFolderStats(folderId: string): Promise<EventStats> {
  if (!isDriveConfigured() || folderId.startsWith('mock-')) {
    const files = getMockFiles(folderId).filter((f) => !f.trashed);
    const totalBytes = files.reduce((acc, f) => acc + (f.size || 0), 0);
    return { photoCount: files.length, totalBytes };
  }

  try {
    const drive = getDriveClient();
    const query = `'${folderId}' in parents and trashed = false and mimeType contains 'image/'`;

    let photoCount = 0;
    let totalBytes = 0;
    let pageToken: string | undefined = undefined;

    do {
      const res: any = await drive.files.list({
        q: query,
        pageSize: 1000,
        pageToken,
        fields: 'nextPageToken, files(id, size)',
      });

      const files = res.data.files || [];
      photoCount += files.length;
      for (const f of files) {
        totalBytes += Number(f.size || 0);
      }

      pageToken = res.data.nextPageToken || undefined;
    } while (pageToken);

    return { photoCount, totalBytes };
  } catch (err) {
    console.error('Error fetching folder stats:', err);
    return { photoCount: 0, totalBytes: 0 };
  }
}

/**
 * Loads event list from Google Drive (_memoryshare_events.json).
 */
export async function loadEventsFromDrive(): Promise<any[] | null> {
  if (!isDriveConfigured()) return null;

  try {
    const drive = getDriveClient();
    const listRes = await drive.files.list({
      q: "name = '_memoryshare_events.json' and trashed = false",
      fields: 'files(id, name)',
      pageSize: 1,
    });

    const file = listRes.data.files?.[0];
    if (!file?.id) return null;

    const fileRes = await drive.files.get(
      { fileId: file.id, alt: 'media' },
      { responseType: 'text' }
    );

    const raw = typeof fileRes.data === 'string' ? fileRes.data : JSON.stringify(fileRes.data);
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    console.warn('Could not load events from Google Drive:', err);
    return null;
  }
}

/**
 * Saves event list to Google Drive (_memoryshare_events.json).
 */
export async function saveEventsToDrive(events: any[]): Promise<boolean> {
  if (!isDriveConfigured()) return false;

  try {
    const drive = getDriveClient();
    const listRes = await drive.files.list({
      q: "name = '_memoryshare_events.json' and trashed = false",
      fields: 'files(id, name)',
      pageSize: 1,
    });

    const file = listRes.data.files?.[0];
    const content = JSON.stringify(events, null, 2);
    const media = {
      mimeType: 'application/json',
      body: Readable.from([content]),
    };

    if (file?.id) {
      await drive.files.update({
        fileId: file.id,
        media,
      });
    } else {
      await drive.files.create({
        requestBody: {
          name: '_memoryshare_events.json',
          mimeType: 'application/json',
        },
        media,
      });
    }

    return true;
  } catch (err) {
    console.error('Failed to save events to Google Drive:', err);
    return false;
  }
}
