import { gt, gte, lt, prerelease, valid } from 'semver'
import { logger } from './logger'

const RELEASES_LATEST_URL = 'https://api.github.com/repos/jmswrnr/spotilocal/releases/latest'
const RELEASES_LIST_PAGE_SIZE = 20
const RELEASES_LIST_URL = `https://api.github.com/repos/jmswrnr/spotilocal/releases?per_page=${RELEASES_LIST_PAGE_SIZE}`
const UPDATE_CHECK_TIMEOUT_MS = 15_000
export const DEFAULT_RELEASES_URL = 'https://github.com/jmswrnr/spotilocal/releases/latest'
// Legacy 0.x releases (e.g. v0.1.1) predated cross-platform installers, latest.yml, and schemaVersion 2.
export const MIN_COMPATIBLE_STABLE_VERSION = '1.0.0'

type GitHubReleaseEntry = {
  tag_name?: unknown
  html_url?: unknown
  draft?: unknown
  prerelease?: unknown
}

export type UpdateCheckResult = {
  ok: boolean
  isUpdateAvailable: boolean
  latestVersion: string | null
  releaseUrl: string | null
  // True/false when a check definitively determined whether a stable release exists, null on failure.
  hasStableRelease: boolean | null
}

const sanitizeReleaseHtmlUrl = (candidate: unknown): string => {
  if (typeof candidate !== 'string' || !candidate) {
    return DEFAULT_RELEASES_URL
  }
  try {
    const parsed = new URL(candidate)
    if (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'github.com' &&
      parsed.port === '' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.pathname.startsWith('/jmswrnr/spotilocal/releases/')
    ) {
      return parsed.href
    }
  } catch {
    // Fall back to default releases page.
  }
  return DEFAULT_RELEASES_URL
}

const isStableReleaseEntry = (entry: GitHubReleaseEntry, version: string): boolean =>
  entry.draft !== true &&
  entry.prerelease !== true &&
  !prerelease(version) &&
  gte(version, MIN_COMPATIBLE_STABLE_VERSION)

/**
 * Determine whether a candidate GitHub release is eligible for the active channel,
 * matching electron-updater's GitHubProvider rules:
 * - Stable (`allowPrerelease: false`): only compatible non-prerelease tags (`>= 1.0.0`).
 * - Beta (`allowPrerelease: true`): compatible stable tags (`>= 1.0.0`) and `-beta.*` tags (ignores `alpha` and custom tags).
 */
const isEligibleRelease = (
  entry: GitHubReleaseEntry,
  version: string,
  allowPrerelease: boolean
): boolean => {
  if (entry.draft === true) {
    return false
  }
  const pre = prerelease(version)
  if (!allowPrerelease) {
    return isStableReleaseEntry(entry, version)
  }
  if (!pre) {
    return entry.prerelease !== true && gte(version, MIN_COMPATIBLE_STABLE_VERSION)
  }
  return String(pre[0]) === 'beta'
}

const buildGithubHeaders = (version: string): Record<string, string> => ({
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': `Spotilocal/${version}`
})

const probeLatestStableRelease = async (
  fetchImpl: typeof globalThis.fetch,
  headers: Record<string, string>,
  signal: AbortSignal
): Promise<boolean | null> => {
  try {
    const response = await fetchImpl(RELEASES_LATEST_URL, { headers, signal })
    if (response.status === 404) {
      return false
    }
    if (!response.ok) {
      return null
    }
    const entry = (await response.json()) as GitHubReleaseEntry
    if (!entry || typeof entry.tag_name !== 'string') {
      return false
    }
    const parsed = valid(entry.tag_name.replace(/^v/, ''))
    return Boolean(parsed && isStableReleaseEntry(entry, parsed))
  } catch {
    return null
  }
}

export const checkHasStableRelease = async (options?: {
  currentVersion?: string
  fetchImpl?: typeof globalThis.fetch
}): Promise<boolean | null> => {
  const version = valid((options?.currentVersion ?? __VERSION__).replace(/^v/, '')) ?? '0.0.0'
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS)

  try {
    return await probeLatestStableRelease(fetchImpl, buildGithubHeaders(version), controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

export const checkForGithubUpdate = async (options?: {
  currentVersion?: string
  allowPrerelease?: boolean
  allowDowngrade?: boolean
  fetchImpl?: typeof globalThis.fetch
}): Promise<UpdateCheckResult> => {
  const currentVersion = valid((options?.currentVersion ?? __VERSION__).replace(/^v/, ''))
  if (!currentVersion) {
    return {
      ok: false,
      isUpdateAvailable: false,
      latestVersion: null,
      releaseUrl: null,
      hasStableRelease: null
    }
  }

  const allowPrerelease = options?.allowPrerelease ?? Boolean(prerelease(currentVersion))
  const allowDowngrade = Boolean(options?.allowDowngrade)
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch
  const url = allowPrerelease ? RELEASES_LIST_URL : RELEASES_LATEST_URL
  const headers = buildGithubHeaders(currentVersion)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS)

  try {
    const response = await fetchImpl(url, {
      headers,
      signal: controller.signal
    })
    if (!allowPrerelease && response.status === 404) {
      return {
        ok: true,
        isUpdateAvailable: false,
        latestVersion: null,
        releaseUrl: null,
        hasStableRelease: false
      }
    }
    if (!response.ok) {
      logger.warn('update-check', `GitHub releases check returned HTTP ${response.status}`)
      return {
        ok: false,
        isUpdateAvailable: false,
        latestVersion: null,
        releaseUrl: null,
        hasStableRelease: null
      }
    }

    const json = (await response.json()) as GitHubReleaseEntry | GitHubReleaseEntry[]
    const entries = Array.isArray(json) ? json : [json]

    let bestVersion: string | null = null
    let bestUrl: string | null = null
    let foundStable = false

    for (const entry of entries) {
      if (!entry || typeof entry.tag_name !== 'string') {
        continue
      }
      const parsed = valid(entry.tag_name.replace(/^v/, ''))
      if (!parsed) {
        continue
      }
      if (isStableReleaseEntry(entry, parsed)) {
        foundStable = true
      }
      if (!isEligibleRelease(entry, parsed, allowPrerelease)) {
        continue
      }
      if (!bestVersion || gt(parsed, bestVersion)) {
        bestVersion = parsed
        bestUrl = sanitizeReleaseHtmlUrl(entry.html_url)
      }
    }

    let hasStableRelease: boolean | null = foundStable
    if (allowPrerelease && !foundStable && entries.length >= RELEASES_LIST_PAGE_SIZE) {
      hasStableRelease = await probeLatestStableRelease(fetchImpl, headers, controller.signal)
    }

    if (!bestVersion) {
      return {
        ok: true,
        isUpdateAvailable: false,
        latestVersion: null,
        releaseUrl: null,
        hasStableRelease
      }
    }

    const available =
      gt(bestVersion, currentVersion) || (allowDowngrade && lt(bestVersion, currentVersion))
    return {
      ok: true,
      isUpdateAvailable: available,
      latestVersion: bestVersion,
      releaseUrl: available ? bestUrl : null,
      hasStableRelease
    }
  } catch (error) {
    logger.warn('update-check', 'Failed to check GitHub releases', error)
    return {
      ok: false,
      isUpdateAvailable: false,
      latestVersion: null,
      releaseUrl: null,
      hasStableRelease: null
    }
  } finally {
    clearTimeout(timer)
  }
}

export const isUpdateAvailable = async (allowPrerelease?: boolean): Promise<boolean> => {
  const result = await checkForGithubUpdate({ allowPrerelease })
  return result.isUpdateAvailable
}
