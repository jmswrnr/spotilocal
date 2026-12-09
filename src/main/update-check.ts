import { gt, prerelease, valid } from 'semver'
import { logger } from './logger'

const RELEASES_LATEST_URL = 'https://api.github.com/repos/jmswrnr/spotilocal/releases/latest'
const RELEASES_LIST_URL = 'https://api.github.com/repos/jmswrnr/spotilocal/releases?per_page=20'
const UPDATE_CHECK_TIMEOUT_MS = 15_000
export const DEFAULT_RELEASES_URL = 'https://github.com/jmswrnr/spotilocal/releases/latest'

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

/**
 * Determine whether a candidate GitHub release is eligible for the active channel,
 * matching electron-updater's GitHubProvider rules:
 * - Stable (`allowPrerelease: false`): only non-prerelease tags.
 * - Beta (`allowPrerelease: true`): stable tags and `-beta.*` tags (ignores `alpha` and custom tags).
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
    return entry.prerelease !== true && !pre
  }
  if (!pre) {
    return true
  }
  return String(pre[0]) === 'beta'
}

export const checkForGithubUpdate = async (options?: {
  currentVersion?: string
  allowPrerelease?: boolean
  fetchImpl?: typeof globalThis.fetch
}): Promise<UpdateCheckResult> => {
  const currentVersion = valid((options?.currentVersion ?? __VERSION__).replace(/^v/, ''))
  if (!currentVersion) {
    return { ok: false, isUpdateAvailable: false, latestVersion: null, releaseUrl: null }
  }

  const allowPrerelease = options?.allowPrerelease ?? Boolean(prerelease(currentVersion))
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch
  const url = allowPrerelease ? RELEASES_LIST_URL : RELEASES_LATEST_URL

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS)

  try {
    const response = await fetchImpl(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': `Spotilocal/${currentVersion}`
      },
      signal: controller.signal
    })
    if (!response.ok) {
      logger.warn('update-check', `GitHub releases check returned HTTP ${response.status}`)
      return { ok: false, isUpdateAvailable: false, latestVersion: null, releaseUrl: null }
    }

    const json = (await response.json()) as GitHubReleaseEntry | GitHubReleaseEntry[]
    const entries = Array.isArray(json) ? json : [json]

    let bestVersion: string | null = null
    let bestUrl: string | null = null

    for (const entry of entries) {
      if (!entry || typeof entry.tag_name !== 'string') {
        continue
      }
      const parsed = valid(entry.tag_name.replace(/^v/, ''))
      if (!parsed || !isEligibleRelease(entry, parsed, allowPrerelease)) {
        continue
      }
      if (!bestVersion || gt(parsed, bestVersion)) {
        bestVersion = parsed
        bestUrl = sanitizeReleaseHtmlUrl(entry.html_url)
      }
    }

    if (!bestVersion) {
      return { ok: true, isUpdateAvailable: false, latestVersion: null, releaseUrl: null }
    }

    const available = gt(bestVersion, currentVersion)
    return {
      ok: true,
      isUpdateAvailable: available,
      latestVersion: bestVersion,
      releaseUrl: available ? bestUrl : null
    }
  } catch (error) {
    logger.warn('update-check', 'Failed to check GitHub releases', error)
    return { ok: false, isUpdateAvailable: false, latestVersion: null, releaseUrl: null }
  } finally {
    clearTimeout(timer)
  }
}

export const isUpdateAvailable = async (allowPrerelease?: boolean): Promise<boolean> => {
  const result = await checkForGithubUpdate({ allowPrerelease })
  return result.isUpdateAvailable
}
