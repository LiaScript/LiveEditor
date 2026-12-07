// Vue compile-time feature flags — required by the esm-bundler build of Vue.
// Parcel has no built-in DefinePlugin equivalent, so we set them on globalThis
// before Vue runs so the typeof-checks in vue/dist/vue.esm-bundler.js resolve.
(globalThis as any).__VUE_OPTIONS_API__ = true;
(globalThis as any).__VUE_PROD_DEVTOOLS__ = false;
(globalThis as any).__VUE_PROD_HYDRATION_MISMATCH_DETAILS__ = false;

import { createApp } from 'vue'
import 'bootstrap/js/dist/modal'

// Configure Monaco Editor web workers for Parcel bundler.
// getWorker (not getWorkerUrl) is required so Parcel recognises the
// new Worker(new URL(...)) pattern and bundles each worker. The workers still
// share a chunk; see editor.worker.ts for the workaround that keeps it loadable.
(window as any).MonacoEnvironment = {
  getWorker: function (_moduleId: string, label: string) {
    // Each language service ships its own worker; returning the generic
    // editor.worker for every label makes the TS/JS/JSON/CSS/HTML services call
    // loadForeignModule on a worker that doesn't support it ("Unexpected usage").
    switch (label) {
      case 'json':
        return new Worker(new URL('./json.worker.ts', import.meta.url), { type: 'module' })
      case 'css':
      case 'scss':
      case 'less':
        return new Worker(new URL('./css.worker.ts', import.meta.url), { type: 'module' })
      case 'html':
      case 'handlebars':
      case 'razor':
        return new Worker(new URL('./html.worker.ts', import.meta.url), { type: 'module' })
      case 'typescript':
      case 'javascript':
        return new Worker(new URL('./ts.worker.ts', import.meta.url), { type: 'module' })
      default:
        return new Worker(new URL('./editor.worker.ts', import.meta.url), { type: 'module' })
    }
  },
}

import { randomString } from './ts/utils'
import { i18n, i18nReady } from './i18n/index'

var app

const pathToRegex = (path) =>
  new RegExp('^' + path.replace(/\//g, '\\/').replace(/:\w+/g, '(.+)') + '$')

const getParams = (match) => {
  const values = match.result.slice(1)
  const keys = Array.from(match.route.path.matchAll(/:(\w+)/g)).map(
    (result) => (result as RegExpMatchArray)[1]
  )

  let params = Object.fromEntries(
    keys.map((key, i) => {
      return [key, values[i]]
    })
  )

  if (match.params) {
    params = {
      ...params,
      ...match.params,
      redirect: undefined,
      params: undefined,
    }
  }

  return params
}

export const navigateTo = (url: string, replace?: boolean) => {
  if (replace) {
    history.replaceState(null, '', url)
  } else {
    history.pushState(null, '', url)
  }
  router()
}

const router = async () => {
  if (location.pathname.startsWith('liascript')) {
    return
  }

  if (window.location.search.startsWith('?%2F')) {
    window.location.search = decodeURIComponent(window.location.search)
    return
  }

  const routes = [
    { path: '/', view: () => import('./views/Index.vue') },
    { path: '/edit', redirect: '?/edit/' + randomString(24) },
    { path: '/edit/:storageId/:connection', view: () => import('./views/Edit.vue') },
    { path: '/edit/:storageId', view: () => import('./views/Edit.vue') },
    {
      path: '/embed/code/edit/:zipCode',
      view: () => import('./views/Zip.vue'),
      params: { embed: true, mode: -1 },
    },
    {
      path: '/embed/code/preview/:zipCode',
      view: () => import('./views/Zip.vue'),
      params: { embed: true, mode: 1 },
    },
    { path: '/embed/code/:zipCode', view: () => import('./views/Zip.vue'), params: { embed: true } },
    { path: '/embed/file/:fileUrl', view: () => import('./views/File.vue'), params: { embed: true } },

    { path: '/show/code/:zipCode', view: () => import('./views/Zip.vue') },
    { path: '/show/file/:fileUrl', view: () => import('./views/File.vue') },
    {
      path: '/export/github/&code=:code&state=:stepId2',
      view: () => import('./views/Export/GitHub/Gist.vue'),
    },
    {
      path: '/export/github/:stepId1',
      view: () => import('./views/Export/GitHub/Gist.vue'),
    },
    // must come first: the greedy (.+) params would otherwise read "owner/repo" as owner
    {
      path: '/github/:owner/:repo/:branchHint',
      view: () => import('./views/GitHub/DirectImport.vue'),
    },
    {
      path: '/github/:owner/:repo',
      view: () => import('./views/GitHub/DirectImport.vue'),
    },
    {
      path: '/gitlab/:target',
      view: () => import('./views/GitLab/DirectImport.vue'),
    },
  ]

  const potentialMatches = routes.map((route) => {
    return {
      route: route,
      result: location.search.slice(1).match(pathToRegex(route.path)),
      redirect: route.redirect,
      params: route.params,
    }
  })

  let match = potentialMatches.find(
    (potentialMatches) => potentialMatches.result !== null
  )

  if (!match) {
    match = {
      route: routes[0],
      result: [location.search],
      redirect: undefined,
      params: undefined,
    }
  }

  if (match && match.redirect) {
    navigateTo(match.redirect, true)
    return
  }

  const params = getParams(match)
  const loader = match.route.view as () => Promise<{ default: any }>

  app?.unmount()

  const [ViewModule] = await Promise.all([loader(), i18nReady])
  app = createApp(ViewModule.default, params)
  app.use(i18n)

  app.mount(document.body)
}

window.addEventListener('popstate', router)

// Offline support: dist/sw.js is generated by `npm run sw` (workbox), so only in production builds.
// Its scope is this folder (e.g. /LiveEditor/), so it never overlaps the LiaScript PWA under /course/.
if (process.env.NODE_ENV === 'production' && 'serviceWorker' in navigator) {
  const swUrl = './sw.js' // a variable, so Parcel does not try to bundle the workbox-generated file
  navigator.serviceWorker.register(swUrl).catch((e) => console.warn('service worker:', e))
}

document.addEventListener('DOMContentLoaded', () => {
  document.body.addEventListener('click', (e) => {
    const target = e.target as Element
    if (target && target.matches('[data-link]')) {
      e.preventDefault()

      // Try to retrieve the href attribute
      let destination = (target as HTMLAnchorElement).getAttribute('href')

      // If href doesn't exist, fallback to the data-link attribute
      if (!destination) {
        destination = target.getAttribute('data-link')
      }

      // If a destination was found, navigate to it
      if (destination) {
        navigateTo(destination)
      } else {
        console.warn('No navigation destination found on the clicked element.')
      }
    }
  })

  router()
})
