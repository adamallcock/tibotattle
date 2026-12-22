// Only the disposable clean-install runner uses this module. The expected
// signature comes from the checked-out publication chain, never the network.
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { CATALOG_FEED_LATEST_PATH, CATALOG_PUBLISHED_DIRECTORY, catalogFeedFiles,
  readPublishedCatalog, verifyPublishedCatalog } from './catalog-published.mjs';

function requireProof(ok, stage) {
  if (!ok) throw Object.assign(new Error('Installed catalog qualification failed'), { emptyProfileStage: stage });
}

export async function expectedInstalledCatalog() {
  const directory = join(fileURLToPath(new URL('../../', import.meta.url)), CATALOG_PUBLISHED_DIRECTORY);
  const verified = await verifyPublishedCatalog(await readPublishedCatalog({ directory }));
  const latest = catalogFeedFiles(verified).find(file => file.path === CATALOG_FEED_LATEST_PATH);
  requireProof(latest && latest.version === verified.latestVersion, 'catalog_publication');
  return latest;
}

const READ_CATALOG = `(async () => {
  const response = await fetch('/api/local/catalog', {
    cache: 'no-store', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(5000)
  });
  if (response.status !== 200 || response.headers.get('cache-control') !== 'no-store') return null;
  return response.json();
})()`;

function checkRoute(dto) {
  requireProof(dto?.schemaVersion === 'local-model-catalog-v1' && dto.active
    && Array.isArray(dto.models) && dto.models.length > 0 && dto.feed?.reason === null
    && ['idle', 'waiting', 'checking'].includes(dto.feed.state)
    && dto.feed.consecutiveFailures === 0 && dto.feed.counters?.persistFailed === 0, 'catalog_route');
}

export async function checkColdCatalog(dashboard) {
  const dto = await dashboard.evaluate(READ_CATALOG);
  checkRoute(dto);
  requireProof(dto.active.source === 'compiled' && dto.active.manifestVersion === null
    && dto.active.manifestDigest === null && dto.candidate === null && dto.pending === null
    && dto.feed.counters.attempts === 0 && dto.feed.lastAttemptAt === null
    && dto.feed.lastSuccessAt === null, 'catalog_compiled');
}

function checkConfirmed(dto, expected) {
  checkRoute(dto);
  const { active, candidate, pending, feed } = dto;
  requireProof(active.source === 'fetched' && active.manifestVersion === expected.version
    && active.manifestDigest === expected.digest && candidate === null && pending === null
    && feed.state === 'idle' && feed.counters.attempts === 1
    && Number.isFinite(Date.parse(feed.lastAttemptAt))
    && Date.parse(feed.lastSuccessAt) >= Date.parse(feed.lastAttemptAt), 'catalog_selection');
}

export async function waitForInstalledCatalog(dashboard, expected, { now = Date.now, wait = delay } = {}) {
  // A normal production launch waits 90–150 seconds after the first snapshot.
  // Do not alter the clock, force a refresh or inject an envelope.
  const deadline = now() + 300_000;
  do {
    const dto = await dashboard.evaluate(READ_CATALOG);
    checkRoute(dto);
    if (dto.active.source === 'fetched' && dto.feed.state === 'idle') {
      checkConfirmed(dto, expected);
      return dto;
    }
    await wait(1500);
  } while (now() < deadline);
  requireProof(false, 'catalog_timeout');
}

export async function checkOfflineCatalog(dashboard, expected, online) {
  const offline = await dashboard.evaluate(READ_CATALOG);
  checkConfirmed(offline, expected);
  requireProof(isDeepStrictEqual(offline.active, online.active)
    && isDeepStrictEqual(offline.models, online.models)
    && offline.feed.lastSuccessAt === online.feed.lastSuccessAt
    && offline.feed.lastAttemptAt === online.feed.lastAttemptAt, 'catalog_restart');
}

export async function checkSavedCatalog(profile, expected) {
  const path = join(profile, 'companion-state', 'private', 'catalog-manifests-v1.json');
  requireProof(await realpath(path) === path, 'catalog_path');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    requireProof(info.isFile() && info.nlink === 1 && info.uid === process.getuid()
      && (info.mode & 0o777) === 0o600 && info.size > 0 && info.size <= 4 * 1_048_576 + 8192, 'catalog_file');
    const held = JSON.parse(await file.readFile('utf8'));
    requireProof(held.schemaVersion === 'local-catalog-manifests-v1'
      && isDeepStrictEqual(held.confirmed, JSON.parse(expected.text))
      && held.candidate === null && held.pending === null, 'catalog_persistence');
  } finally {
    await file.close();
  }
}
