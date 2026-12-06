import DOMPurify from 'dompurify'
import MarkdownIt from 'markdown-it'
import { ref } from 'vue'
import type { HighlighterCore } from 'shiki/core'
import type { BundledLanguage } from 'shiki'

/**
 * Markdown → 安全 HTML。
 *
 * 两个关键取舍：
 *  1. 模型输出一律视为不可信内容，render 之后必须过 DOMPurify —— 提示注入可以
 *     诱导模型吐出 <script> 或 <img onerror>，直接 v-html 等于把本机交给它。
 *  2. 流式过程中关闭 Shiki 高亮：每来一个增量就重新高亮整段代码代价太高，
 *     等消息落地后再整体高亮一次。
 *
 * 内存瘦身：shiki/core + JS 正则引擎 + 单语言动态 import 懒加载。
 * 启动时不预编译 25 种语言（其嵌入式 TextMate 语法多达 231 个 scopeName，
 * 一次性加载会常驻 ~60MB RSS 并把主包撑大到 3.4MB）；仅在实际遇到某语言
 * 代码块时动态加载对应单个 chunk，并在加载完成后触发含代码块的组件补高亮。
 */

type LangLoader = () => Promise<{ default: unknown }>

const LANG_LOADERS: Record<string, LangLoader> = {
  typescript: () => import('shiki/dist/langs/typescript.mjs'),
  javascript: () => import('shiki/dist/langs/javascript.mjs'),
  tsx: () => import('shiki/dist/langs/tsx.mjs'),
  jsx: () => import('shiki/dist/langs/jsx.mjs'),
  vue: () => import('shiki/dist/langs/vue.mjs'),
  html: () => import('shiki/dist/langs/html.mjs'),
  css: () => import('shiki/dist/langs/css.mjs'),
  json: () => import('shiki/dist/langs/json.mjs'),
  python: () => import('shiki/dist/langs/python.mjs'),
  bash: () => import('shiki/dist/langs/bash.mjs'),
  shellscript: () => import('shiki/dist/langs/shellscript.mjs'),
  sql: () => import('shiki/dist/langs/sql.mjs'),
  markdown: () => import('shiki/dist/langs/markdown.mjs'),
  yaml: () => import('shiki/dist/langs/yaml.mjs'),
  toml: () => import('shiki/dist/langs/toml.mjs'),
  ini: () => import('shiki/dist/langs/ini.mjs'),
  rust: () => import('shiki/dist/langs/rust.mjs'),
  go: () => import('shiki/dist/langs/go.mjs'),
  java: () => import('shiki/dist/langs/java.mjs'),
  c: () => import('shiki/dist/langs/c.mjs'),
  cpp: () => import('shiki/dist/langs/cpp.mjs'),
  diff: () => import('shiki/dist/langs/diff.mjs'),
  xml: () => import('shiki/dist/langs/xml.mjs'),
  powershell: () => import('shiki/dist/langs/powershell.mjs'),
  dockerfile: () => import('shiki/dist/langs/dockerfile.mjs')
}

const LANG_ALIASES: Record<string, string> = {
  ts: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  sh: 'bash',
  shell: 'shellscript',
  zsh: 'shellscript',
  yml: 'yaml',
  md: 'markdown',
  rs: 'rust',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  h: 'c',
  ps1: 'powershell',
  pwsh: 'powershell',
  docker: 'dockerfile'
}

/** 归一化代码块语言标识到已支持的规范语言名；不支持时返回 null。 */
export function resolveHighlightLang(raw: string): BundledLanguage | null {
  const key = raw.trim().toLowerCase()
  if (!key) return null
  const canonical = LANG_ALIASES[key] ?? key
  return canonical in LANG_LOADERS ? (canonical as BundledLanguage) : null
}

let highlighterPromise: Promise<HighlighterCore | null> | null = null
let highlightEnabled = true

/**
 * fence 回调同步读取的实例。必须先于 highlighterReady / highlighterVersion 翻转前赋值，
 * 避免 watch 重渲染首轮命中 null。
 */
let resolvedHighlighter: HighlighterCore | null = null
const loadedLangs = new Set<string>()
const loadingLangs = new Map<string, Promise<void>>()

/** 响应式高亮就绪态（兼容既有监听）与单语言增量版本号。 */
export const highlighterReady = ref(false)
export const highlighterVersion = ref(0)

function ensureHighlighterCore(): Promise<HighlighterCore | null> {
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      try {
        // 核心引擎、正则转译器与主题一并动态懒加载：无代码块时不解析 Shiki 核心，省下首屏包体与 V8 内存
        const [
          { createHighlighterCore },
          { createJavaScriptRegexEngine },
          { default: githubLight },
          { default: githubDark }
        ] = await Promise.all([
          import('shiki/core'),
          import('shiki/engine/javascript'),
          import('shiki/dist/themes/github-light.mjs'),
          import('shiki/dist/themes/github-dark.mjs')
        ])
        const highlighter = await createHighlighterCore({
          themes: [githubLight, githubDark],
          langs: [],
          engine: createJavaScriptRegexEngine()
        })
        resolvedHighlighter = highlighter
        return highlighter
      } catch (error) {
        console.error('[markdown] Shiki 初始化失败，代码块将不高亮', error)
        return null
      }
    })()
  }
  return highlighterPromise
}

/** 按需加载单个语言语法，加载完后递增 highlighterVersion 驱动含该语言的代码块补高亮。 */
export function ensureLanguageLoaded(rawLang: string): Promise<void> {
  const canonical = resolveHighlightLang(rawLang)
  if (!canonical) return Promise.resolve()
  if (loadedLangs.has(canonical)) return Promise.resolve()
  const inflight = loadingLangs.get(canonical)
  if (inflight) return inflight

  const task = (async () => {
    try {
      const highlighter = await ensureHighlighterCore()
      if (!highlighter) return
      const loader = LANG_LOADERS[canonical]
      if (!loader) return
      const mod = await loader()
      const regs = Array.isArray(mod.default) ? mod.default : [mod.default]
      await highlighter.loadLanguage(...(regs as never[]))
      loadedLangs.add(canonical)
      highlighterReady.value = true
      highlighterVersion.value++
    } catch (error) {
      console.error(`[markdown] Shiki 语言 ${canonical} 加载失败`, error)
    } finally {
      loadingLangs.delete(canonical)
    }
  })()

  loadingLangs.set(canonical, task)
  return task
}

/**
 * 按需预热高亮器：仅在调用方显式请求时加载指定语言（默认 typescript），
 * 不再在模块导入时全量预编译 25 种语言。
 */
export async function preloadHighlighter(langs: string[] = ['typescript']): Promise<HighlighterCore | null> {
  const highlighter = await ensureHighlighterCore()
  if (!highlighter) return null
  await Promise.all(langs.map((l) => ensureLanguageLoaded(l)))
  highlighterReady.value = true
  return highlighter
}

/** 测试辅助：读取当前已加载进内存的语言集合。 */
export function getLoadedHighlightLangs(): string[] {
  return [...loadedLangs]
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function currentTheme(): 'github-light' | 'github-dark' {
  return highlightTheme === 'dark' ? 'github-dark' : 'github-light'
}

let highlightTheme: 'light' | 'dark' = 'light'

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true
})

// file:/// 必须可点击，但有两道默认拦截：
// 1) validateLink 把 file: 当危险协议，连显式 [名](file://...) 都拒绝成链——只放行 file://，仍拦 javascript:/vbscript:；
// 2) 内置 linkify 只认 http(s)/ftp/mailto，裸 file:///F:/... 保持纯文本——注册 file: 协议兜底。
try {
  const defaultValidate = md.validateLink.bind(md)
  md.validateLink = (url: string): boolean => {
    if (/^file:\/\//i.test(url.trim())) return true
    try {
      return defaultValidate(url)
    } catch {
      return false
    }
  }
} catch {
  // 极端版本无 validateLink 时忽略
}
// file:// + 至少 1 个非空字符即成链（覆盖 file:///F:/a.png 与 file://host/share）。
try {
  const fileValidate = (text: string, pos: number): number | false => {
    const tail = text.slice(pos)
    const m = /^\/\/[^\s<>"']*/.exec(tail)
    if (!m || m[0].length <= 2) return false
    return m[0].length
  }
  ;(
    md.linkify as unknown as {
      add: (schema: string, def: unknown) => void
    }
  ).add('file:', { validate: fileValidate })
} catch {
  // linkify 已注册或版本不支持时忽略：显式 [text](file://...) 仍可走 link_open 打标
}

md.renderer.rules.fence = (tokens, index) => {
  const token = tokens[index]
  const requested = token.info.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  const lang = requested || 'text'
  const code = token.content
  const canonical = resolveHighlightLang(requested)

  if (highlightEnabled && canonical) {
    if (resolvedHighlighter && loadedLangs.has(canonical)) {
      try {
        const html = resolvedHighlighter.codeToHtml(code, {
          lang: canonical,
          theme: currentTheme()
        })
        return `<div class="code-block" data-lang="${escapeHtml(lang)}">${html}</div>`
      } catch {
        // 落到下面的纯文本分支
      }
    } else {
      // 懒加载该单个语言，完成后通过 highlighterVersion 触发代码块补高亮
      void ensureLanguageLoaded(canonical)
    }
  }

  return `<div class="code-block" data-lang="${escapeHtml(lang)}"><pre><code>${escapeHtml(code)}</code></pre></div>`
}

const renderToken = md.renderer.rules.link_open
md.renderer.rules.link_open = (tokens, index, options, env, self) => {
  tokens[index].attrSet('target', '_blank')
  tokens[index].attrSet('rel', 'noopener noreferrer')
  // 右侧查看器：http(s) 与工程内文件链接加标记，前端点击委托统一进右侧。
  // file:/// 显式打标为 file（linkify 注册后裸 file:// 也能成链）。
  const rawHref = tokens[index].attrGet('href') ?? ''
  const href = typeof rawHref === 'string' ? rawHref : String(rawHref)
  if (/^https?:\/\//i.test(href)) {
    tokens[index].attrSet('data-viewer', 'web')
  } else if (
    /^file:\/\//i.test(href) ||
    /^[A-Za-z]:[\\/]/.test(href) ||
    href.startsWith('/') ||
    /^[^\s]+\.[A-Za-z0-9]{1,5}$/.test(href)
  ) {
    tokens[index].attrSet('data-viewer', 'file')
  }
  return renderToken
    ? renderToken(tokens, index, options, env, self)
    : self.renderToken(tokens, index, options)
}

export function renderMarkdown(
  source: string,
  options: { highlight: boolean; dark: boolean }
): string {
  highlightEnabled = options.highlight
  highlightTheme = options.dark ? 'dark' : 'light'
  const html = md.render(linkifyBareFileUrls(source))
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ['target', 'data-lang', 'data-viewer'],
    // 默认 ALLOWED_URI_REGEXP 不含 file:，不放行的话 file:/// 链接会被消毒成纯文本——这就是“根本点不开”的直接原因之一。
    ALLOWED_URI_REGEXP:
      /^(?:(?:(?:f|ht)tps?|file|mailto|tel|callto|sms|cid|xmpp|shangbo-image|data|blob):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i
  })
}

/**
 * 裸 file:/// 文本兜底链化（不依赖 linkify-it 版本行为）：
 * 把正文里孤立的 file://... 包成 [url](url)，显式 [text](file://...) 不重复包，
 * 反引号/围栏代码块内的路径不动（避免改代码语义）。
 */
export function linkifyBareFileUrls(source: string): string {
  const fenceRe = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/g
  const parts = source.split(fenceRe)
  for (let i = 0; i < parts.length; i += 1) {
    // 奇数段是代码，原样保留
    if (i % 2 === 1) continue
    parts[i] = parts[i].replace(
      /(?<![\]\(="'])(file:\/\/+[^\s<>"'）)]+)/gi,
      (_m, url: string) => {
        // 去掉末尾中文标点/英文标点（，。；、！？,. ;:!?），避免把句号吃进链接
        const trail = /[，。；、！？,. ;:!?]+$/.exec(url)
        let clean = url
        let suffix = ''
        if (trail) {
          clean = url.slice(0, -trail[0].length)
          suffix = trail[0]
        }
        return `[${clean}](${clean})${suffix}`
      }
    )
  }
  return parts.join('')
}

/**
 * file:// URL 还原成本机绝对路径（供工程外文件走系统默认程序打开）：
 * - file:///F:/a/b.png → F:/a/b.png
 * - file://F:/a/b.png → F:/a/b.png
 * - file:///F|/a/b.png（旧式 IE 盘符）→ F:/a/b.png
 * - 非 Windows 盘符路径 / UNC 网络路径返回 null（主进程 app:openPath 本就拒绝 UNC，这里提前拦）。
 */
export function fileUrlToAbsolutePath(href: string): string | null {
  if (!/^file:\/\//i.test(href.trim())) return null
  let decoded = href.trim()
  try {
    decoded = decodeURIComponent(decoded)
  } catch {
    // 非法转义（如裸 %）用原文
  }
  let rest = decoded.replace(/^file:\/+/i, '')
  // 旧式 file:///F|/path
  rest = rest.replace(/^([A-Za-z])\|/, '$1:')
  // file:///F:/... strip 后是 F:/...；file:/// + /F:/... 类变体统一去掉首个 /
  if (/^\/[A-Za-z]:\//.test(rest)) rest = rest.slice(1)
  const normalized = rest.replace(/\\/g, '/')
  if (/^[A-Za-z]:\//.test(normalized)) return normalized
  return null
}

/**
 * 把点击到的 href 换算成工程内相对路径：
 * - Windows 绝对路径（G:\proj\src\a.ts）必须落在 workingDir 之内才换算，
 *   越界或未绑定目录直接返回 null（禁止旧版硬截取盘符的错误换算）；
 * - 裸相对路径（src/a.ts）原样返回，由主进程 resolveViewerPath 再做边界校验。
 */
export function resolveViewerRelPath(
  href: string,
  workingDir: string | null | undefined
): string | null {
  // file:///F:/... 先还原成 F:/... 再走下面的工程内换算
  const absFromFile = fileUrlToAbsolutePath(href)
  const input = absFromFile ?? href
  let decoded = input
  try {
    decoded = decodeURIComponent(input)
  } catch {
    // 非法转义序列（如裸 %）时用原文，不抛错
  }
  const normalized = decoded.replace(/\\/g, '/')
  const isWinAbs = /^[A-Za-z]:\//.test(normalized)
  if (isWinAbs) {
    if (!workingDir) return null
    const root = workingDir.replace(/\\/g, '/').replace(/\/+$/, '')
    const lowerHref = normalized.toLowerCase()
    const lowerRoot = root.toLowerCase()
    if (lowerHref !== lowerRoot && !lowerHref.startsWith(lowerRoot + '/')) return null
    const rel = normalized.slice(root.length).replace(/^\/+/, '')
    return rel || null
  }
  // POSIX 绝对路径（/src/a.ts）视为工程根相对路径；裸相对路径直接返回。
  const rel = normalized.replace(/^\.\//, '').replace(/^\/+/, '')
  return rel || null
}

/**
 * Markdown 内容区统一点击委托：
 * - data-viewer=web：进右侧 iframe；
 * - data-viewer=file：工程内按 workingDir 换算后进右侧查看器；
 *   工程外绝对路径（file:///F:/... 或 F:\...，workingDir 覆盖不到时）
 *   回退走系统默认程序打开（主进程 app:openPath 自带可执行/UNC 拦截）。
 * 返回 true 表示已接管（调用方应 preventDefault）。
 */
export function handleViewerLinkClick(
  event: MouseEvent,
  open: {
    openWeb(url: string): void
    openFile(conversationId: string, relPath: string): Promise<void> | void
    openExternalPath?: (absPath: string) => void
  },
  conversationId: string | null,
  workingDir?: string | null
): boolean {
  const target = (event.target as HTMLElement | null)?.closest?.('a[data-viewer]')
  if (!target) return false
  const anchor = target as HTMLAnchorElement
  const kind = anchor.getAttribute('data-viewer')
  const href = anchor.getAttribute('href') ?? ''
  if (!href) return false
  if (kind === 'web' && /^https?:\/\//i.test(href)) {
    open.openWeb(href)
    return true
  }
  if (kind === 'file' && conversationId) {
    const rel = resolveViewerRelPath(href, workingDir ?? null)
    if (rel) {
      void open.openFile(conversationId, rel)
      return true
    }
    // 工程外回退：file:// 或裸盘符绝对路径，且调用方给了系统打开通道才接管
    if (open.openExternalPath) {
      const abs =
        fileUrlToAbsolutePath(href) ??
        (() => {
          let decoded = href
          try {
            decoded = decodeURIComponent(href)
          } catch {
            // 用原文
          }
          const normalized = decoded.replace(/\\/g, '/')
          return /^[A-Za-z]:\//.test(normalized) ? normalized : null
        })()
      if (abs) {
        open.openExternalPath(abs)
        return true
      }
    }
  }
  return false
}
