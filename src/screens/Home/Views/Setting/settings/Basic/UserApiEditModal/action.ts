import {
  PRESET_README_PATH,
  PRESET_USER_API_SOURCES,
  getPresetMirrors,
  parsePresetReadme,
  type PresetMirror,
  type PresetUserApiSource,
} from '@/config/presetUserApi'
import { setApiSource } from '@/core/apiSource'
import { importUserApi, upsertUserApi } from '@/core/userApi'
import { getData, saveData } from '@/plugins/storage'
import settingState from '@/store/setting/state'
import { readFile } from '@/utils/fs'
import { log } from '@/utils/log'
import { httpFetch } from '@/utils/request'
import { toast } from '@/utils/tools'

const presetMirrorCacheKey = 'user_api_preset_mirror'
const presetSourcesCacheKey = 'user_api_preset_sources_cache'
const presetSourcesCacheMaxAge = 6 * 60 * 60 * 1000
const presetReadmeTimeout = 8_000
const presetScriptTimeout = 15_000
/** 记忆通道单独探测时的超时，避免失效通道白白吃掉一个完整超时 */
const presetStickyProbeTimeout = 6_000
/** 音源脚本必须以块注释头开始，用于拦掉加速站返回的 200 HTML 挑战页 */
const SCRIPT_HEADER_RXP = /^\s*\/\*[\s\S]*?\*\//

const fetchText = async (url: string, timeout: number) => {
  const resp = await httpFetch(url, { method: 'get', timeout }).promise
  if (resp.statusCode !== 200) throw new Error(`HTTP ${resp.statusCode}`)
  if (typeof resp.body != 'string') throw new Error('Invalid response')
  return resp.body
}

const assertScript = (text: string) => {
  if (text.length > 9_000_000) throw new Error('Too large script')
  if (!SCRIPT_HEADER_RXP.test(text)) throw new Error('Invalid script')
  return text
}

export const fetchOnlineScript = async (url: string, timeout = presetScriptTimeout) =>
  assertScript(await fetchText(url, timeout))

/** 同批镜像同时发起，先返回有效内容者胜出，其余立即取消 */
const raceMirrors = <T>(
  mirrors: PresetMirror[],
  assert: (text: string) => T,
  timeout: number
) =>
  new Promise<{ value: T; mirrorId: string }>((resolve, reject) => {
    const requests: Array<{ cancelHttp: () => void }> = []
    let lastError: any
    let failed = 0
    let settled = false

    for (const mirror of mirrors) {
      const request = httpFetch(mirror.url, { method: 'get', timeout })
      requests.push(request)
      void request.promise
        .then((resp) => {
          if (resp.statusCode !== 200) throw new Error(`HTTP ${resp.statusCode}`)
          if (typeof resp.body != 'string') throw new Error('Invalid response')
          return assert(resp.body as string)
        })
        .then((value) => {
          if (settled) return
          settled = true
          for (const item of requests) {
            if (item !== request) item.cancelHttp()
          }
          resolve({ value, mirrorId: mirror.id })
        })
        .catch((error: any) => {
          lastError = error
          if (settled) return
          if (++failed < mirrors.length) return
          reject(lastError)
        })
    }
  })

/** 将上次成功的通道提到首位，供下一轮优先命中 */
const resolveMirrors = async (path: string) => {
  const mirrors = getPresetMirrors(path)
  const stickyId = (await getData<string>(presetMirrorCacheKey)) ?? ''
  const index = mirrors.findIndex((mirror) => mirror.id == stickyId)
  if (index < 1) return { mirrors, stickyHit: index == 0 }
  return {
    mirrors: [mirrors[index], ...mirrors.slice(0, index), ...mirrors.slice(index + 1)],
    stickyHit: true,
  }
}

const fetchWithMirrors = async <T>(
  path: string,
  assert: (text: string) => T,
  timeout: number
): Promise<T> => {
  const { mirrors, stickyHit } = await resolveMirrors(path)
  const groups: Array<{ mirrors: PresetMirror[]; timeout: number }> = []
  let rest = mirrors
  // 上次成功的通道先单独探测，命中则整轮只发一个请求
  if (stickyHit && rest.length > 1) {
    groups.push({ mirrors: [rest[0]], timeout: Math.min(timeout, presetStickyProbeTimeout) })
    rest = rest.slice(1)
  }
  while (rest.length) {
    groups.push({ mirrors: rest.slice(0, 2), timeout })
    rest = rest.slice(2)
  }

  let lastError: any
  for (const group of groups) {
    try {
      const result = await raceMirrors(group.mirrors, assert, group.timeout)
      void saveData(presetMirrorCacheKey, result.mirrorId)
      return result.value
    } catch (error) {
      lastError = error
    }
  }
  throw lastError ?? new Error('Request failed')
}

const fetchPresetSources = () =>
  fetchWithMirrors(
    PRESET_README_PATH,
    (text) => {
      const sources = parsePresetReadme(text)
      if (!sources.length) throw new Error('No sources found in README')
      return sources
    },
    presetReadmeTimeout
  )

const fetchScriptWithMirrors = (path: string) =>
  fetchWithMirrors(path, assertScript, presetScriptTimeout)

interface PresetSourcesCache {
  at: number
  sources: PresetUserApiSource[]
}

/**
 * 获取预置音源清单：命中缓存直接返回，否则拉取 README 解析。
 * 拉取失败时退回缓存或内置清单，保证导入入口始终可用。
 */
export const loadPresetSources = async ({
  force = false,
}: { force?: boolean } = {}): Promise<{
  sources: PresetUserApiSource[]
  offline: boolean
}> => {
  const cache = await getData<PresetSourcesCache>(presetSourcesCacheKey)
  const cached = cache?.sources?.length ? cache : null

  if (!force && cached && Date.now() - cached.at < presetSourcesCacheMaxAge) {
    return { sources: cached.sources, offline: false }
  }

  try {
    const sources = await fetchPresetSources()
    void saveData(presetSourcesCacheKey, { at: Date.now(), sources } as PresetSourcesCache)
    return { sources, offline: false }
  } catch (error: any) {
    log.warn('load preset api sources failed:', error?.message ?? error)
    return { sources: cached?.sources ?? PRESET_USER_API_SOURCES, offline: true }
  }
}

export const handleImportScript = async (script: string) => {
  return importUserApi(script)
    .then(() => {
      toast(global.i18n.t('user_api_import_success_tip'))
      return true
    })
    .catch((error: any) => {
      log.error(error.stack)
      toast(global.i18n.t('user_api_import_failed_tip', { message: error.message }), 'long')
      return false
    })
}

export const handleImportOnlineUrl = async (url: string) => {
  try {
    return await handleImportScript(await fetchOnlineScript(url))
  } catch (error: any) {
    toast(global.i18n.t('user_api_import_failed_tip', { message: error.message }), 'long')
    return false
  }
}

export const handleImportPresetOnlineUrl = async (id: string, path: string) => {
  try {
    await upsertUserApi(id, await fetchScriptWithMirrors(path))
    if (settingState.setting['common.apiSource'] == id) setApiSource(id)
    toast(global.i18n.t('user_api_import_success_tip'))
    return true
  } catch (error: any) {
    log.error(error.stack)
    toast(global.i18n.t('user_api_import_failed_tip', { message: error.message }), 'long')
    return false
  }
}

export const handleImportLocalFile = (path: string) => {
  // toast(global.i18n.t('setting_backup_part_import_list_tip_unzip'))
  void readFile(path)
    .then(async (script) => {
      if (script == null) throw new Error('Read file failed')
      void handleImportScript(script)
    })
    .catch((error: any) => {
      toast(global.i18n.t('user_api_import_failed_tip', { message: error.message }), 'long')
    })
}
