import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const hostRoot = process.env.DSH_CONTROLS_HOST_ROOT
const requireSDK = createRequire(hostRoot
  ? pathToFileURL(join(hostRoot, 'package.json'))
  : new URL('../../package.json', import.meta.url))

// Resolve from the same Host anchor as the adapter under test. Native Session
// identity must survive the loaded SDK's instanceof and Store attachment checks.
export const loadSDK = name => import(pathToFileURL(requireSDK.resolve(name)).href)
const [{ buildSessionHeader, checkSessionLog }, { ArraySessionData }, { Session }] = await Promise.all([
  loadSDK('@deepseek-ai/dsh-session'), loadSDK('@deepseek-ai/dsh-session-data'), loadSDK('@deepseek-ai/dsh-session-store'),
])

function arraySessionData(id, seed, header, inheritedEventCount) {
  return new ArraySessionData(checkSessionLog(id, header, seed, inheritedEventCount, 'snapshot'))
}

// Detached native Session. Let alpha.4 add only the markers its create mode owns:
// a non-empty replay or an explicitly seeded fork, not an empty unseeded log.
export function createTestSession(id, seed, header, inheritedEventCount, projections) {
  return Session.fromData(arraySessionData(id, seed, header, inheritedEventCount), { mode: 'create', projections })
}

// Own the data until this context disposes the published Session. Unlike a
// detached Session, this one runs the Store's native lifecycle and publication.
export async function mountTestSession(ctx, store, id, meta) {
  const data = arraySessionData(id, undefined, buildSessionHeader(id, meta))
  try {
    const session = store.prepare(data, { mode: 'create' })
    await data.flush()
    ctx.effect(() => {
      const detach = store.enter(session)
      try { store.announce(session) } catch (error) { detach(); throw error }
      return async () => { try { detach() } finally { await data.close() } }
    }, 'mountTestSession')
    return session
  } catch (error) {
    await data.close()
    throw error
  }
}
