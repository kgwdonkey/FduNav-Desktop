import {createCipheriv} from 'node:crypto'
import {net, type Session} from 'electron'
import {asciiControl, headerBreak} from '../shared/control-characters.ts'
import {identityOrigins} from './network/trusted-origins.ts'
import {busLists, busSessionExpired} from './campus-bus.ts'

export const portal = 'https://webvpn.fudan.edu.cn'
const services = new Set(['fdjwgl', 'yjsxk', 'yzsfwapp', 'zlapp', 'my', 'ecard', 'mlibrary',
    'elearning', 'jwc', 'gs', 'xk'].map(host => `https://${host}.fudan.edu.cn`))
const classroom = 'http://10.64.130.6'

export class CampusVpnError extends Error {
}

function prefix(url: URL) {
    const key = Buffer.from('wrdvpnisthebest!')
    const cipher = createCipheriv('aes-128-cfb', key, key)
    const host = Buffer.concat([key, cipher.update(url.hostname), cipher.final()]).toString('hex')
    return `${portal}/${url.protocol.slice(0, -1)}/${host}/`
}

const identities = identityOrigins.map(origin => prefix(new URL(origin)))
const elearning = 'https://elearning.fudan.edu.cn'
const elearningBase = prefix(new URL(elearning))
const cardBase = prefix(new URL('https://ecard.fudan.edu.cn'))
const communityBases = ['auth', 'forum', 'danke', 'image'].map(host => prefix(new URL('https://' + host + '.fduhole.com')))

function validAddress(value: string) {
    return typeof value === 'string' && value.length <= 8192 && !asciiControl.test(value) &&
        !/[\\\s#]/.test(value) && URL.canParse(value)
}

export function communityTarget(value: string, method: string) {
    if (!validAddress(value)) return null
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.href !== value ||
        /%2f|%5c|%25|%2e|\/\//i.test(url.pathname)) return null
    if (!communityAllowed(url, method)) return null
    return prefix(url) + url.pathname.slice(1) + url.search
}

function communityAllowed({hostname, pathname, search}: URL, method: string) {
    if (method === 'POST') return hostname === 'auth.fduhole.com' && !search && /^\/api\/(?:login|refresh)$/.test(pathname)
    if (method !== 'GET') return false
    switch (hostname) {
        case 'forum.fduhole.com':
            return /^\/api\/(?:floors\/search|holes|holes\/[1-9][0-9]{0,18}(?:\/floors)?)$/.test(pathname)
        case 'danke.fduhole.com':
            return /^\/api\/(?:v3\/course_groups\/search|v3\/course_groups\/[1-9][0-9]{0,18}|courses\/[A-Za-z0-9_-]{1,64}\/reviews)$/.test(pathname)
        case 'image.fduhole.com':
            return pathname.length > 1
        default:
            return false
    }
}

const busUrl = new URL(busLists)
const busTarget = prefix(busUrl) + busUrl.pathname.slice(1)

export function serviceLogin(url: string, base: string) {
    if (url === busTarget) return busTarget
    if (url.startsWith(base + 'data_tables/')) return base
    if (url.startsWith(elearningBase + 'api/')) return elearningBase + 'dash'
    if (url === cardBase + 'epay/consume/query') return cardBase + 'epay/consume/index'
    return url
}

function nextPage(url: string, link?: string | string[]) {
    if (!url.startsWith(elearningBase + 'api/v1/') || !link) return
    const raw = String(link).match(/<([^>]+)>\s*;\s*rel="next"/i)?.[1]
    if (!raw) return
    const original = elearning + '/' + url.slice(elearningBase.length)
    const parsed = new URL(raw, original)
    const next = parsed.href.startsWith(elearningBase) ? elearning + '/' + parsed.href.slice(elearningBase.length) : parsed.href
    const page = new URL(next)
    if (!next.startsWith(elearning + '/api/v1/') || !vpnTarget(next) ||
        page.pathname !== new URL(original).pathname || [...page.searchParams.keys()].some(k => /token|ticket|session|csrf/i.test(k))) {
        throw new CampusVpnError('eLearning 分页地址未获准。')
    }
    return '<' + next + '>; rel="next"'
}

export function vpnTarget(input: string) {
    if (!validAddress(input)) return null
    const url = new URL(input)
    const address = input.split('?', 1)[0]
    if (address !== url.origin && !address.startsWith(url.origin + '/')) return null
    const rawPath = address.slice(url.origin.length)
    if (url.username || url.password || url.port || url.pathname.startsWith('//') ||
        /%2f|%5c|%25|%2e|\/\.{1,2}(?:\/|$)/i.test(rawPath)) return null
    if (url.origin === classroom) {
        if (!['/', '/daystatus.asp'].includes(url.pathname) ||
            [...url.searchParams.keys()].some(k => !['b', 'day', 'c', 'p'].includes(k))) return null
    } else if (!services.has(url.origin)) return null
    const base = prefix(url)
    return {base, href: base + url.pathname.slice(1) + url.search, classroom: url.origin === classroom}
}

export function isIdentity(value: string) {
    return identityOrigins.some(origin => value.startsWith(origin + '/')) || identities.some(base => value.startsWith(base))
}

export function portalPage(value: string) {
    if (!value.startsWith(portal + '/')) return false
    const path = new URL(value).pathname.toLowerCase()
    if (path.startsWith('/portal/')) return true
    const page = path.endsWith('/') ? path.slice(0, -1) : path
    return ['', '/', '/index', '/index.html', '/portal', '/vpn/index', '/vpn/index.html', '/welcome'].includes(page)
}

export function isVpnLogin(value: string) {
    return value.startsWith(portal + '/') && /^\/(?:login|auth|cas|logout)(?:[./]|$)/i.test(new URL(value).pathname)
}

export function loginAllowed(value: string, target?: string) {
    if (!URL.canParse(value)) return false
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        /^\/[^/]*%|^\/\/|%2f|%5c|%25/i.test(url.pathname)) return false
    if (isIdentity(url.href)) return true
    if (url.origin !== portal) return false
    if (target && url.href.startsWith(target)) return true
    const path = url.pathname.slice(1).toLowerCase()
    const slash = path.indexOf('/')
    if (slash === -1) return path !== 'logout'
    const service = path.slice(0, slash)
    return service !== 'logout' && !['http', 'https', 'ws', 'wss', 'connection'].includes(service.replace(/-\d+$/, ''))
}

export interface VpnRequest {
    communityAuthorization?: string
    method?: 'GET' | 'POST'
    headers?: Record<string, string>
    body?: string
    signal?: AbortSignal
}

export type VpnReply = {redirect: string} | {response: Response, signIn: boolean, portalReady: boolean, portalLogin: boolean}

export function exchange(ses: Session, url: string, input: VpnRequest, signal: AbortSignal) {
    if (signal.aborted) throw new CampusVpnError('WebVPN 请求已取消。')
    const headers: Record<string, string> = {}
    if (input.communityAuthorization !== undefined) {
        if (!communityBases.some(base => url.startsWith(base)) ||
            !/^Bearer [A-Za-z0-9._~+/=-]{1,16000}$/.test(input.communityAuthorization)) {
            throw new CampusVpnError('社区认证参数无效。')
        }
        headers.authorization = input.communityAuthorization
    }
    for (const [name, value] of Object.entries(input.headers ?? {})) {
        if (/^(?:accept|content-type|x-requested-with)$/i.test(name) && typeof value === 'string' &&
            value.length <= 512 && !headerBreak.test(value)) headers[name.toLowerCase()] = value
    }
    const card = input.method === 'POST' && url === cardBase + 'epay/consume/query'
    if (card) headers.referer = cardBase + 'epay/consume/index'
    return new Promise<VpnReply>((resolve, reject) => {
        const request = net.request({
            url, method: input.method ?? 'GET', session: ses, credentials: 'include',
            headers, cache: 'no-store', redirect: 'manual', referrerPolicy: card ? 'same-origin' : 'no-referrer',
            ...(card ? {origin: portal} : {}),
            bypassCustomProtocolHandlers: true
        })
        let done = false
        function finish(result: VpnReply | string) {
            if (done) return
            done = true
            signal.removeEventListener('abort', cancel)
            if (typeof result === 'string') reject(new CampusVpnError(result))
            else resolve(result)
            if (typeof result === 'string' || 'redirect' in result) request.abort()
        }
        const cancel = () => {
            finish('WebVPN 请求已取消或超时。')
        }
        const failed = () => {
            finish('无法读取复旦 WebVPN 响应，请检查网络后重试。')
        }
        signal.addEventListener('abort', cancel, {once: true})
        request.on('error', failed)
        request.on('abort', failed)
        request.on('redirect', (_status, _method, location) => {
            finish({redirect: location})
        })
        request.on('response', response => {
            const parts: Buffer[] = []
            let length = 0
            response.on('error', failed)
            response.on('aborted', failed)
            response.on('end', () => {
                if (done) return
                const status = response.statusCode
                if (status < 200 || status > 599 || (status >= 300 && status < 400)) {
                    failed()
                    return
                }
                try {
                    const bytes = Buffer.concat(parts)
                    const page = bytes.toString('utf8', 0, 131072)
                    const isDocument = page.trimStart().startsWith('<')
                    const signIn = (isDocument && /(?:<input[^>]+type\s*=\s*["']?password|<form[^>]+id=["']logon|id\.fudan\.edu\.cn\/authserver\/login|<title[^>]*>[^<]*(?:统一身份认证|资源访问控制系统\s*登录)|cas_login=true)/i.test(page)) ||
                        (url === busTarget && status === 200 && busSessionExpired(page))
                    const portalReady = isDocument && /(?:退出登录|退出系统|注销|常用站点|快速跳转|\/logout|vpn-portal|vpn-resource|<title>\s*资源访问控制系统\s*<\/title>[^]*id=["']app["'])/i.test(page)
                    const portalLogin = signIn && /<title[^>]*>[^<]*资源访问控制系统|\/login\?cas_login=true/i.test(page)
                    const type = String(response.headers['content-type'] ?? 'text/plain')
                    const body = status === 204 || status === 205 ? null : bytes
                    const link = nextPage(url, response.headers.link)
                    const safe = new Headers({'Content-Type': type})
                    if (link) safe.set('Link', link)
                    finish({response: new Response(body, {status, headers: safe}), signIn, portalReady, portalLogin})
                } catch {
                    failed()
                }
            })
            response.on('data', (chunk: Buffer) => {
                if (done) return
                length += chunk.length
                if (length > 8 * 1024 * 1024) {
                    finish('WebVPN 返回内容超过大小限制。')
                    return
                }
                parts.push(chunk)
            })
        })
        try {
            request.end(input.body)
        } catch {
            failed()
        }
    })
}
