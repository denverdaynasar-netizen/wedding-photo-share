import { NextRequest, NextResponse } from 'next/server';
import { getPhotoThumbnail } from '@/lib/google-drive';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    if (!id) {
      return NextResponse.json({ error: 'Missing photo ID' }, { status: 400 });
    }

    const { data, stream, mimeType, size, isThumbnail } = await getPhotoThumbnail(id);

    const headers = new Headers();
    headers.set('Content-Type', mimeType || 'image/jpeg');

    if (isThumbnail) {
      // Cache real thumbnails at Vercel's Edge CDN for 30 days so repeated views use 0 Fast Origin Transfer
      headers.set(
        'Cache-Control',
        'public, max-age=86400, s-maxage=2592000, stale-while-revalidate=86400, immutable'
      );
      headers.set('CDN-Cache-Control', 'public, s-maxage=2592000, stale-while-revalidate=86400');
      headers.set('Vercel-CDN-Cache-Control', 'public, s-maxage=2592000, stale-while-revalidate=86400');
      headers.set('X-Photo-Source', 'drive-thumb');
    } else {
      // Short cache when falling back to full image for brand-new uploads, so CDN refreshes once Drive generates thumbnailLink
      headers.set('Cache-Control', 'public, max-age=60, s-maxage=60');
      headers.set('CDN-Cache-Control', 'public, s-maxage=60');
      headers.set('Vercel-CDN-Cache-Control', 'public, s-maxage=60');
      headers.set('X-Photo-Source', 'drive-full-fallback');
    }

    if (size) {
      headers.set('Content-Length', size.toString());
    }

    if (data) {
      return new NextResponse(data, {
        status: 200,
        headers,
      });
    }

    if (!stream) {
      return NextResponse.json({ error: 'Photo stream unavailable' }, { status: 404 });
    }

    // Convert node stream to web ReadableStream
    const webStream = new ReadableStream({
      start(controller) {
        stream.on('data', (chunk) => controller.enqueue(chunk));
        stream.on('end', () => controller.close());
        stream.on('error', (err) => controller.error(err));
      },
      cancel() {
        stream.destroy();
      },
    });

    return new NextResponse(webStream, {
      status: 200,
      headers,
    });
  } catch (err: any) {
    console.error('Error fetching photo thumbnail:', err);
    return NextResponse.json({ error: 'Photo not found or inaccessible' }, { status: 404 });
  }
}
