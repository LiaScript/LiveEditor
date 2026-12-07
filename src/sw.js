// Offline support for LiaEdit. Built into dist/sw.js by `npm run sw` (workbox injectManifest).
// All workbox modules must be touched at top level: the browser only keeps importScripts() from install.
importScripts(
  'https://storage.googleapis.com/workbox-cdn/releases/7.0.0/workbox-sw.js',
)

workbox.setConfig({ debug: false })
workbox.core.clientsClaim()

// The whole app (editor, Monaco chunks, workers, LiaScript preview in liascript/).
// Pages are opened as ?/edit/<id> or liascript/index.html? (empty query, which workbox's
// ignoreURLParametersMatching would keep), so the query is cut off when looking up the
// cached copy; every other precached file has a content hash.
workbox.precaching.precacheAndRoute(self.__WB_MANIFEST, {
  urlManipulation: ({ url }) => {
    const path = new URL(url.pathname, url)
    return [path.pathname.endsWith('/') ? new URL('index.html', path) : path]
  },
})

// Resources from other hosts (imported templates, CDN scripts, images): network first,
// last copy as offline fallback. APIs and authenticated requests are never stored.
// The cap matters: this origin's storage quota is shared with the courses' IndexedDB.
workbox.routing.registerRoute(
  ({ url, request }) =>
    url.origin !== self.location.origin &&
    !url.hostname.startsWith('api.') &&
    !url.pathname.includes('/api/') &&
    !request.headers.has('authorization') &&
    !request.headers.has('private-token'),
  new workbox.strategies.NetworkFirst({
    cacheName: 'liaedit-external',
    networkTimeoutSeconds: 5,
    plugins: [
      new workbox.expiration.ExpirationPlugin({
        maxEntries: 200,
        purgeOnQuotaError: true,
      }),
    ],
  }),
)
