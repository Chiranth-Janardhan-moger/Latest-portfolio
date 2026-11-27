import { MobileApp } from '../types';

export interface AppReleaseInfo {
  version?: string;
  apkUrl?: string;
  publishedAt?: string;
  fdroidVersion?: string;
}

export interface ServerAppRepoConfig {
  repo: string;
  fdroidPackage?: string;
}

const STORAGE_KEY = 'portfolio_app_releases_v2';
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes cache

export function getRepoFromGithubUrl(url?: string): string | null {
  if (!url) return null;
  const match = url.match(/github\.com\/([^/]+\/[^/#?]+)/i);
  return match ? match[1].replace(/\.git$/, '') : null;
}

export function getFdroidPackageFromUrl(url?: string): string | null {
  if (!url) return null;
  const match = url.match(/f-droid\.org\/(?:[a-z]{2}(?:-[A-Z]{2})?\/)?packages\/([^/#?]+)/i);
  return match ? match[1] : null;
}

export function normalizeVersionTag(version: string): string {
  const trimmed = version.trim();
  if (!trimmed) return trimmed;
  return /^\d/.test(trimmed) ? `v${trimmed}` : trimmed;
}

function parseSemverParts(version: string): number[] | null {
  const cleaned = version.replace(/^v/i, '').trim();
  const core = cleaned.split(/[-+]/)[0];
  if (!/^\d+(\.\d+)*$/.test(core)) return null;
  return core.split('.').map(n => parseInt(n, 10) || 0);
}

/**
 * Compares two semantic version strings (ignoring leading "v").
 * Returns > 0 if newVer > currentVer, 0 if equal, < 0 if older.
 */
export function compareVersions(newVer: string, currentVer?: string): number {
  if (!currentVer) return 1;
  const cleanNew = newVer.replace(/^v/i, '').trim();
  const cleanCurr = currentVer.replace(/^v/i, '').trim();
  if (cleanNew === cleanCurr) return 0;

  const pNew = parseSemverParts(cleanNew);
  const pCurr = parseSemverParts(cleanCurr);
  if (!pNew || !pCurr) return 0;

  for (let i = 0; i < Math.max(pNew.length, pCurr.length); i++) {
    const a = pNew[i] || 0;
    const b = pCurr[i] || 0;
    if (a !== b) return a - b;
  }
  return 0;
}

export function isVersionNewerOrEqual(newVer: string, currentVer?: string): boolean {
  return compareVersions(newVer, currentVer) >= 0;
}

export function selectApkDownloadUrl(
  assets?: Array<{ name: string; browser_download_url: string }>,
  fallbackUrl?: string
): string | undefined {
  if (!assets || !assets.length) return fallbackUrl;

  const apks = assets.filter(a => a.name.toLowerCase().endsWith('.apk'));
  if (!apks.length) return fallbackUrl;

  const arm64 = apks.find(a => a.name.toLowerCase().includes('arm64-v8a'));
  if (arm64) return arm64.browser_download_url;

  const appNamed = apks.find(a => {
    const l = a.name.toLowerCase();
    return !l.includes('armeabi') && !l.includes('x86') && !l.includes('v7a') && !l.startsWith('app-');
  });
  if (appNamed) return appNamed.browser_download_url;

  const universal = apks.find(a => {
    const l = a.name.toLowerCase();
    return !l.includes('armeabi') && !l.includes('x86') && !l.includes('v7a');
  });
  if (universal) return universal.browser_download_url;

  return apks[0].browser_download_url;
}

function pickHighestSemverTag(tags: Array<{ name: string }>): string | undefined {
  let best: string | undefined;
  for (const tag of tags) {
    if (!tag?.name || !parseSemverParts(tag.name)) continue;
    if (!best || compareVersions(tag.name, best) > 0) {
      best = tag.name;
    }
  }
  return best;
}

async function fetchFdroidVersion(pkg: string): Promise<string | undefined> {
  try {
    const res = await fetch(`https://f-droid.org/api/v1/packages/${encodeURIComponent(pkg)}`, {
      headers: { Accept: 'application/json' }
    });
    if (!res.ok) return undefined;
    const data: any = await res.json();
    const packages: Array<{ versionName?: string; versionCode?: number }> = Array.isArray(data?.packages)
      ? data.packages
      : [];
    if (!packages.length) return undefined;

    // Prefer the package matching suggestedVersionCode or highest versionCode
    const suggested = data?.suggestedVersionCode;
    const matched = suggested
      ? packages.find(p => p.versionCode === suggested)
      : packages.reduce((top, cur) => ((cur.versionCode || 0) > (top.versionCode || 0) ? cur : top), packages[0]);
    const ver = matched?.versionName || packages[0]?.versionName;
    return ver ? normalizeVersionTag(ver) : undefined;
  } catch {
    return undefined;
  }
}

async function fetchLatestTagFromReleasesAtom(repo: string): Promise<string | undefined> {
  if (typeof window !== 'undefined') return undefined; // Avoid browser CORS on github.com HTML/Atom
  try {
    const res = await fetch(`https://github.com/${repo}/releases.atom`, {
      headers: { 'User-Agent': 'Portfolio-Release-Checker/1.0' }
    });
    if (!res.ok) return undefined;
    const xml = await res.text();
    const tagMatches = Array.from(xml.matchAll(/\/releases\/tag\/([^"<\s]+)/g))
      .map(m => ({ name: decodeURIComponent(m[1]) }));
    return pickHighestSemverTag(tagMatches);
  } catch {
    return undefined;
  }
}

export async function fetchRepoReleaseInfo(
  repo: string,
  options?: {
    fdroidPackage?: string;
    githubToken?: string;
    fallbackApkUrl?: string;
  }
): Promise<AppReleaseInfo | null> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github.v3+json'
  };
  if (typeof window === 'undefined') {
    headers['User-Agent'] = 'Portfolio-Release-Checker/1.0';
  }
  if (options?.githubToken) {
    headers.Authorization = `Bearer ${options.githubToken}`;
  }

  const [releaseRes, tagsRes, fdroidVersion] = await Promise.all([
    fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers }).catch(() => null),
    fetch(`https://api.github.com/repos/${repo}/tags?per_page=15`, { headers }).catch(() => null),
    options?.fdroidPackage ? fetchFdroidVersion(options.fdroidPackage) : Promise.resolve(undefined)
  ]);

  let releaseData: any = null;
  if (releaseRes?.ok) {
    releaseData = await releaseRes.json().catch(() => null);
  }

  let latestTag: string | undefined;
  if (tagsRes?.ok) {
    const tagsData: any = await tagsRes.json().catch(() => null);
    if (Array.isArray(tagsData)) {
      latestTag = pickHighestSemverTag(tagsData);
    }
  }

  // Fallback to GitHub Atom feed when REST API is rate-limited on shared serverless IPs
  if (!releaseData && !latestTag) {
    latestTag = await fetchLatestTagFromReleasesAtom(repo);
  }

  const releaseTag = releaseData?.tag_name ? normalizeVersionTag(releaseData.tag_name) : undefined;
  const normalizedLatestTag = latestTag ? normalizeVersionTag(latestTag) : undefined;

  let version: string | undefined;
  let apkUrl: string | undefined;
  let publishedAt: string | undefined = releaseData?.published_at;

  if (normalizedLatestTag && (!releaseTag || compareVersions(normalizedLatestTag, releaseTag) > 0)) {
    // A newer GitHub tag exists than the latest published release (or no release exists yet)
    version = normalizedLatestTag;
    apkUrl = `https://github.com/${repo}/releases/tag/${latestTag}`;
  } else if (releaseTag) {
    version = releaseTag;
    apkUrl = selectApkDownloadUrl(releaseData?.assets, options?.fallbackApkUrl)
      || `https://github.com/${repo}/releases/tag/${releaseData.tag_name}`;
  }

  if (!version && !fdroidVersion) return null;

  return {
    ...(version ? { version, apkUrl, publishedAt } : {}),
    ...(fdroidVersion ? { fdroidVersion } : {})
  };
}

export async function fetchServerAppReleases(
  configs: Record<string, ServerAppRepoConfig>,
  githubToken?: string
): Promise<Record<string, AppReleaseInfo>> {
  const results: Record<string, AppReleaseInfo> = {};

  await Promise.all(
    Object.entries(configs).map(async ([appId, cfg]) => {
      try {
        const info = await fetchRepoReleaseInfo(cfg.repo, {
          fdroidPackage: cfg.fdroidPackage,
          githubToken
        });
        if (info) {
          results[appId] = info;
        }
      } catch (err) {
        console.warn(`[Releases] Error fetching release for ${cfg.repo}:`, err);
      }
    })
  );

  return results;
}

export function getCachedAppReleases(): Record<string, AppReleaseInfo> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.timestamp === 'number' && Date.now() - parsed.timestamp < CACHE_TTL_MS) {
      return parsed.data || {};
    }
  } catch {}
  return {};
}

export function saveCachedAppReleases(data: Record<string, AppReleaseInfo>): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      timestamp: Date.now(),
      data
    }));
  } catch {}
}

export async function fetchLatestAppReleases(apps: MobileApp[]): Promise<Record<string, AppReleaseInfo>> {
  // 1. Try internal backend API endpoint first (supports Atom fallback & server caching)
  try {
    const res = await fetch('/api/apps/releases', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (data && typeof data === 'object' && Object.keys(data).length > 0) {
        saveCachedAppReleases(data);
        return data;
      }
    }
  } catch {
    // Fall back to direct GitHub + F-Droid API requests
  }

  // 2. Direct browser API fallback
  const results: Record<string, AppReleaseInfo> = {};
  await Promise.allSettled(
    apps.map(async (app) => {
      const repo = getRepoFromGithubUrl(app.githubUrl);
      if (!repo) return;
      const fdroidPackage = getFdroidPackageFromUrl(app.fdroidUrl) || undefined;
      const info = await fetchRepoReleaseInfo(repo, {
        fdroidPackage,
        fallbackApkUrl: app.apkUrl
      });
      if (info) {
        results[app.id] = info;
      }
    })
  );

  if (Object.keys(results).length > 0) {
    saveCachedAppReleases(results);
  }

  return results;
}

export function mergeAppReleases(
  apps: MobileApp[],
  releases: Record<string, AppReleaseInfo>
): MobileApp[] {
  if (!releases || Object.keys(releases).length === 0) return apps;

  return apps.map(app => {
    const rel = releases[app.id];
    if (!rel) return app;

    let nextVersion = app.version;
    let nextApkUrl = app.apkUrl;
    if (rel.version && isVersionNewerOrEqual(rel.version, app.version)) {
      const isStrictlyNewer = compareVersions(rel.version, app.version) > 0;
      nextVersion = rel.version;
      if (rel.apkUrl) {
        nextApkUrl = rel.apkUrl;
      } else if (isStrictlyNewer && app.githubUrl) {
        nextApkUrl = `${app.githubUrl}/releases/tag/${rel.version}`;
      }
    }

    let nextFdroidVersion = app.fdroidVersion;
    if (rel.fdroidVersion && isVersionNewerOrEqual(rel.fdroidVersion, app.fdroidVersion)) {
      nextFdroidVersion = rel.fdroidVersion;
    }

    return {
      ...app,
      version: nextVersion,
      apkUrl: nextApkUrl,
      fdroidVersion: nextFdroidVersion
    };
  });
}
