const sourceRepo = 'zhujinrun/ikun-music-source'
const sourceRepoBranch = 'main'
const rawBase = `https://raw.githubusercontent.com/${sourceRepo}/${sourceRepoBranch}`

/**
 * 镜像优先级说明：
 * 1. jsdelivr 走 CDN，命中率与速度最好，作为首选；
 * 2. gh-proxy 为 README 推荐的加速站中实测可用且最快的一个；
 * 3. github-raw 为官方源，内容最可信，但国内常不可达，故排在加速站之后；
 * 4. gh.llkk.cc 实测经常连接失败，仅作最后兜底，避免挤占前面通道的等待时间。
 */
const presetUserApiMirrors = [
  {
    id: 'jsdelivr-fastly',
    getUrl: (path: string) =>
      `https://fastly.jsdelivr.net/gh/${sourceRepo}@${sourceRepoBranch}/${path}`,
  },
  {
    id: 'jsdelivr',
    getUrl: (path: string) =>
      `https://cdn.jsdelivr.net/gh/${sourceRepo}@${sourceRepoBranch}/${path}`,
  },
  {
    id: 'gh-proxy',
    getUrl: (path: string) => `https://gh-proxy.org/${rawBase}/${path}`,
  },
  {
    id: 'github-raw',
    getUrl: (path: string) => `${rawBase}/${path}`,
  },
  {
    id: 'gh-llkk',
    getUrl: (path: string) => `https://gh.llkk.cc/${rawBase}/${path}`,
  },
] as const

export interface PresetMirror {
  id: string
  url: string
}

export const PRESET_README_PATH = 'README.md'

export const getPresetMirrors = (path: string): PresetMirror[] =>
  presetUserApiMirrors.map((mirror) => ({ id: mirror.id, url: mirror.getUrl(path) }))

export interface PresetUserApiSource {
  /** 稳定 id，导入时用于 upsert 覆盖旧脚本 */
  id: string
  name: string
  /** 仓库内相对路径，如 ikun/latest.js */
  path: string
}

/** 仅允许命中仓库内的单层目录 + latest.js，避免 README 被篡改后指向站外脚本 */
const SAFE_PATH_RXP = /^[\w.-]+\/latest\.js$/
/** 一个条目以 <a id="slug"></a> 锚点 + ### 标题开始，直到下一个锚点或二三级标题 */
const SECTION_RXP =
  /<a id="([\w-]+)"><\/a>\s*###[ \t]+(.+?)\r?\n([\s\S]*?)(?=\r?\n(?:<a id="|#{2,3}[ \t])|$)/g
/** 从条目正文提取仓库内相对路径，忽略 README 中写死的外部域名与仓库名 */
const PATH_RXP =
  /(?:raw\.githubusercontent\.com|github\.com)\/[^/\s]+\/[^/\s]+\/(?:main|master)\/([\w.-]+\/latest\.js)/

const createSource = (key: string, name: string, path: string): PresetUserApiSource => ({
  id: `user_api_preset_${key}`,
  name,
  path,
})

/**
 * 解析音源仓库 README 中的「在线导入」清单。
 * 结构约定：`<a id="slug"></a>` + `### 名称` + 若干代码块（内含 latest.js 链接）。
 * 返回顺序与 README 一致，按路径去重。
 */
export const parsePresetReadme = (markdown: string): PresetUserApiSource[] => {
  if (typeof markdown != 'string' || !markdown) return []
  const sources: PresetUserApiSource[] = []
  const seen = new Set<string>()
  let result: RegExpExecArray | null

  SECTION_RXP.lastIndex = 0
  while ((result = SECTION_RXP.exec(markdown))) {
    const slug = result[1].trim()
    const rawName = result[2].trim()
    if (!slug) continue
    const path = PATH_RXP.exec(result[3])?.[1] ?? `${slug}/latest.js`
    if (!SAFE_PATH_RXP.test(path) || seen.has(path)) continue
    seen.add(path)
    // 用目录名而不是锚点作为身份，即使 README 改了锚点也不会产生重复条目
    const key = path.split('/')[0]
    sources.push(createSource(key, rawName.replace(/[*_`]/g, '').trim() || slug, path))
  }

  return sources
}

/**
 * 内置兜底清单：README 拉取失败且本地无缓存时使用。
 * 已移除 lx（上游已下架，脚本含恶意关机逻辑）。
 */
const fallbackSources = [
  { key: 'ikun', name: 'ikun音源' },
  { key: 'huibq', name: 'Huibq_lxmusic源' },
  { key: 'flower', name: '野花' },
  { key: 'grass', name: '野草' },
  { key: 'juhe', name: '聚合API接口' },
  { key: 'sixyin', name: '六音音源' },
] as const

export const PRESET_USER_API_SOURCES: PresetUserApiSource[] = fallbackSources.map((item) =>
  createSource(item.key, item.name, `${item.key}/latest.js`)
)
