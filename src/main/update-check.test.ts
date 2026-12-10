import { describe, expect, it, vi } from 'vitest'
import { checkForGithubUpdate, checkHasStableRelease } from './update-check'

vi.mock('./logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  }
}))

const mockJsonResponse = (body: unknown, ok = true, status = 200) =>
  vi.fn(async () => ({
    ok,
    status,
    json: async () => body
  })) as unknown as typeof globalThis.fetch

describe('checkForGithubUpdate (stable & beta channels)', () => {
  it('checks /releases/latest for stable users and ignores prereleases', async () => {
    const fetchImpl = mockJsonResponse({
      tag_name: 'v2.0.0',
      html_url: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0',
      draft: false,
      prerelease: false
    })

    const res = await checkForGithubUpdate({
      currentVersion: '0.1.1',
      allowPrerelease: false,
      fetchImpl
    })

    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.github.com/repos/jmswrnr/spotilocal/releases/latest',
      expect.any(Object)
    )
    expect(res).toEqual({
      ok: true,
      isUpdateAvailable: true,
      latestVersion: '2.0.0',
      releaseUrl: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0',
      hasStableRelease: true
    })
  })

  it('auto-enables beta channel for -beta builds, updates beta.1 -> beta.2, reports hasStableRelease=false, and ignores alpha/rc/drafts', async () => {
    const fetchImpl = mockJsonResponse([
      {
        tag_name: 'v2.0.0-alpha.5',
        html_url: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0-alpha.5',
        draft: false,
        prerelease: true
      },
      {
        tag_name: 'v2.0.0-rc.1',
        html_url: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0-rc.1',
        draft: false,
        prerelease: true
      },
      {
        tag_name: 'v2.0.0-beta.3',
        html_url: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0-beta.3',
        draft: true,
        prerelease: true
      },
      {
        tag_name: 'v2.0.0-beta.2',
        html_url: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0-beta.2',
        draft: false,
        prerelease: true
      },
      {
        tag_name: 'v2.0.0-beta.1',
        html_url: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0-beta.1',
        draft: false,
        prerelease: true
      }
    ])

    // Omitting allowPrerelease auto-detects from currentVersion (`2.0.0-beta.1`)
    const res = await checkForGithubUpdate({
      currentVersion: '2.0.0-beta.1',
      fetchImpl
    })

    expect(res).toEqual({
      ok: true,
      isUpdateAvailable: true,
      latestVersion: '2.0.0-beta.2',
      releaseUrl: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0-beta.2',
      hasStableRelease: false
    })
  })

  it('graduates beta users cleanly to stable 2.0.0 once published', async () => {
    const fetchImpl = mockJsonResponse([
      {
        tag_name: 'v2.0.0',
        html_url: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0',
        draft: false,
        prerelease: false
      },
      {
        tag_name: 'v2.0.0-beta.2',
        html_url: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0-beta.2',
        draft: false,
        prerelease: true
      }
    ])

    const res = await checkForGithubUpdate({
      currentVersion: '2.0.0-beta.2',
      allowPrerelease: true,
      fetchImpl
    })

    expect(res).toEqual({
      ok: true,
      isUpdateAvailable: true,
      latestVersion: '2.0.0',
      releaseUrl: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0',
      hasStableRelease: true
    })
  })

  it('allows switching from a newer beta back to an older stable only when allowDowngrade=true', async () => {
    const latestStable = {
      tag_name: 'v1.0.0',
      html_url: 'https://github.com/jmswrnr/spotilocal/releases/tag/v1.0.0',
      draft: false,
      prerelease: false
    }

    const withDowngrade = await checkForGithubUpdate({
      currentVersion: '1.1.0-beta.0',
      allowPrerelease: false,
      allowDowngrade: true,
      fetchImpl: mockJsonResponse(latestStable)
    })
    expect(withDowngrade).toEqual({
      ok: true,
      isUpdateAvailable: true,
      latestVersion: '1.0.0',
      releaseUrl: 'https://github.com/jmswrnr/spotilocal/releases/tag/v1.0.0',
      hasStableRelease: true
    })

    const withoutDowngrade = await checkForGithubUpdate({
      currentVersion: '1.1.0-beta.0',
      allowPrerelease: false,
      allowDowngrade: false,
      fetchImpl: mockJsonResponse(latestStable)
    })
    expect(withoutDowngrade).toEqual({
      ok: true,
      isUpdateAvailable: false,
      latestVersion: '1.0.0',
      releaseUrl: null,
      hasStableRelease: true
    })
  })

  it('treats 404 on /releases/latest as ok with hasStableRelease=false and exposes checkHasStableRelease', async () => {
    const notFoundRes = await checkForGithubUpdate({
      currentVersion: '1.0.0-beta.0',
      allowPrerelease: false,
      fetchImpl: mockJsonResponse({ message: 'Not Found' }, false, 404)
    })
    expect(notFoundRes).toEqual({
      ok: true,
      isUpdateAvailable: false,
      latestVersion: null,
      releaseUrl: null,
      hasStableRelease: false
    })

    expect(
      await checkHasStableRelease({
        currentVersion: '1.0.0-beta.0',
        fetchImpl: mockJsonResponse({ tag_name: 'v1.0.0', draft: false, prerelease: false })
      })
    ).toBe(true)
    expect(
      await checkHasStableRelease({
        currentVersion: '1.0.0-beta.0',
        fetchImpl: mockJsonResponse({}, false, 404)
      })
    ).toBe(false)
    expect(
      await checkHasStableRelease({
        currentVersion: '1.0.0-beta.0',
        fetchImpl: mockJsonResponse({}, false, 500)
      })
    ).toBeNull()
  })

  it('allows opted-in stable users to see newer betas and fails safely on HTTP errors', async () => {
    const optInFetch = mockJsonResponse([
      {
        tag_name: 'v2.1.0-beta.1',
        html_url: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.1.0-beta.1',
        draft: false,
        prerelease: true
      },
      {
        tag_name: 'v2.0.0',
        html_url: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0',
        draft: false,
        prerelease: false
      }
    ])

    const optIn = await checkForGithubUpdate({
      currentVersion: '2.0.0',
      allowPrerelease: true,
      fetchImpl: optInFetch
    })
    expect(optIn).toEqual({
      ok: true,
      isUpdateAvailable: true,
      latestVersion: '2.1.0-beta.1',
      releaseUrl: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.1.0-beta.1',
      hasStableRelease: true
    })

    const errorRes = await checkForGithubUpdate({
      currentVersion: '2.0.0',
      allowPrerelease: false,
      fetchImpl: mockJsonResponse({}, false, 500)
    })
    expect(errorRes).toEqual({
      ok: false,
      isUpdateAvailable: false,
      latestVersion: null,
      releaseUrl: null,
      hasStableRelease: null
    })
  })

  it('ignores legacy 0.x stable releases (e.g. v0.1.1) for hasStableRelease and beta-to-stable downgrades', async () => {
    const legacyOnlyList = mockJsonResponse([
      {
        tag_name: 'v1.0.0-beta.0',
        html_url: 'https://github.com/jmswrnr/spotilocal/releases/tag/v1.0.0-beta.0',
        draft: false,
        prerelease: true
      },
      {
        tag_name: 'v0.1.1',
        html_url: 'https://github.com/jmswrnr/spotilocal/releases/tag/v0.1.1',
        draft: false,
        prerelease: false
      }
    ])

    const betaRes = await checkForGithubUpdate({
      currentVersion: '1.0.0-beta.0',
      allowPrerelease: true,
      fetchImpl: legacyOnlyList
    })
    expect(betaRes).toEqual({
      ok: true,
      isUpdateAvailable: false,
      latestVersion: '1.0.0-beta.0',
      releaseUrl: null,
      hasStableRelease: false
    })

    const legacyLatest = {
      tag_name: 'v0.1.1',
      html_url: 'https://github.com/jmswrnr/spotilocal/releases/tag/v0.1.1',
      draft: false,
      prerelease: false
    }
    const forcedDowngrade = await checkForGithubUpdate({
      currentVersion: '1.0.0-beta.0',
      allowPrerelease: false,
      allowDowngrade: true,
      fetchImpl: mockJsonResponse(legacyLatest)
    })
    expect(forcedDowngrade).toEqual({
      ok: true,
      isUpdateAvailable: false,
      latestVersion: null,
      releaseUrl: null,
      hasStableRelease: false
    })

    expect(
      await checkHasStableRelease({
        currentVersion: '1.0.0-beta.0',
        fetchImpl: mockJsonResponse(legacyLatest)
      })
    ).toBe(false)
  })
})
