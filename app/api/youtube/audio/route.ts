import { NextRequest, NextResponse } from 'next/server';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { runProcess } from '@/lib/runProcess';
import { youtubeVideoId } from '@/lib/youtube';
import { checkRateLimit, getClientIP, rateLimitConfigs } from '@/lib/rateLimit';

/**
 * POST /api/youtube/audio — audio (m4a) of one YouTube video.
 *
 * Called by the mastering app, which runs on a host without yt-dlp. This image
 * installs it, so the download happens here. The endpoint is not public: it
 * needs the shared secret in the `x-klipgram-secret` header.
 */
export const runtime = 'nodejs';
export const maxDuration = 180;

const MAX_BYTES = 150 * 1024 * 1024;
const TIMEOUT_MS = 150_000;

function checkSecret(request: NextRequest): 'ok' | 'unset' | 'denied' {
  const expected = process.env.YOUTUBE_IMPORT_SECRET?.trim();
  if (!expected) return 'unset';

  const given = Buffer.from(request.headers.get('x-klipgram-secret')?.trim() ?? '');
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted) ? 'ok' : 'denied';
}

/** Last meaningful line of a yt-dlp error. */
function lastLine(stderr: string): string {
  const lines = stderr.split('\n').map((line) => line.trim()).filter(Boolean);
  const error = lines.filter((line) => /error/i.test(line)).pop() ?? lines.pop() ?? '';
  return error.replace(/^ERROR:\s*/i, '').slice(0, 300);
}

function tooMany(retryAfter?: number) {
  return NextResponse.json(
    { error: 'Batas unduhan tercapai. Coba lagi nanti.' },
    {
      status: 429,
      headers: { 'Retry-After': String(retryAfter ?? 60), 'Cache-Control': 'no-store' },
    },
  );
}

export async function POST(request: NextRequest) {
  const ip = getClientIP(request);
  const access = checkSecret(request);

  if (access === 'unset') {
    return NextResponse.json(
      { error: 'YOUTUBE_IMPORT_SECRET belum di-set di server.' },
      { status: 503 },
    );
  }

  if (access === 'denied') {
    // Only refused calls use this tiny bucket, so it never eats the budget of
    // real traffic from the same IP.
    const flood = checkRateLimit(`youtube-audio:anon:${ip}`, rateLimitConfigs.youtubeAudioUntrusted);
    if (!flood.success) return tooMany(flood.retryAfter);
    return NextResponse.json({ error: 'Secret tidak valid.' }, { status: 401 });
  }

  // Calls with the right secret share one larger budget. They come from the
  // mastering app, so one of its users must not use up the others' quota.
  const trusted = checkRateLimit(`youtube-audio:secret:${ip}`, rateLimitConfigs.youtubeAudioTrusted);
  if (!trusted.success) return tooMany(trusted.retryAfter);

  let body: { url?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Permintaan tidak valid.' }, { status: 400 });
  }

  const videoId = typeof body.url === 'string' ? youtubeVideoId(body.url) : null;
  if (!videoId) {
    return NextResponse.json({ error: 'Link YouTube tidak valid.' }, { status: 400 });
  }

  const dir = await mkdtemp(join(tmpdir(), 'yt-audio-'));
  const cookies = process.env.YTDLP_COOKIES?.trim();

  try {
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--extract-audio',
      '--audio-format', 'm4a',
      // ~128 kbps: enough for comparison and keeps the response small.
      '--audio-quality', '5',
      '-o', join(dir, 'audio.%(ext)s'),
      ...(cookies ? ['--cookies', cookies] : []),
      `https://www.youtube.com/watch?v=${videoId}`,
    ];

    const { code, stderr, aborted } = await runProcess('yt-dlp', args, {
      timeoutMs: TIMEOUT_MS,
      signal: request.signal,
    });

    if (aborted) {
      return NextResponse.json({ error: 'Unduhan dibatalkan.' }, { status: 499 });
    }

    const produced = (await readdir(dir)).find((name) => name.startsWith('audio.'));
    if (code !== 0 || !produced) {
      return NextResponse.json(
        { error: `yt-dlp gagal: ${lastLine(stderr) || 'tanpa file keluaran.'}` },
        { status: 502 },
      );
    }

    const path = join(dir, produced);
    if ((await stat(path)).size > MAX_BYTES) {
      return NextResponse.json({ error: 'Audio lebih dari 150 MB.' }, { status: 413 });
    }

    return new NextResponse(new Uint8Array(await readFile(path)), {
      headers: {
        'Content-Type': 'audio/mp4',
        'Content-Disposition': `attachment; filename="youtube-${videoId}.m4a"`,
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if ((error as { code?: string }).code === 'ENOENT') {
      return NextResponse.json({ error: 'yt-dlp tidak ada di image ini.' }, { status: 501 });
    }
    return NextResponse.json({ error: `Gagal mengunduh: ${message}` }, { status: 500 });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
