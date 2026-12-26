import {randomUUID} from 'node:crypto'
import {get as getClassroomPage} from 'node:http'
import {BrowserWindow, net, session, type Session} from 'electron'
import {load} from 'cheerio'
import type {AccountService} from './accounts'
import type {ExternalRequest} from '../shared/plugin-access'
import {campusResult, campusTarget, type CampusScope} from './campus-policy'
import {limitedBody} from './plugin-network'
import {Readable} from 'node:stream'
import {busLists, busLoginRedirect, busSessionExpired} from './campus-bus.ts'

const cardIndex = 'https://ecard.fudan.edu.cn/epay/consume/index'
const auth = ['https://uis.fudan.edu.cn', 'https://id.fudan.edu.cn']

function readClassroom(pathname: string, params: URLSearchParams, signal: AbortSignal) {
    const building = params.get('b')
    const date = params.get('day')
    if (!building || !/^(HGD|HGX|H[2-6]|F[12]|J[AB]|Z2)$/.test(building) ||
        !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('无效的教室查询。')
    const path = pathname === '/daystatus.asp' ? '/daystatus.asp?b=' + building + '&day=' + date
        : '/?b=' + building + '&c=&p=&day=' + date
    return new Promise<Response>((resolve, reject) => {
        const request = getClassroomPage({hostname: '10.64.130.6', port: 80, path, agent: false, signal}, response => {
            if (response.statusCode !== 200) {
                response.destroy()
                reject(new Error('教室查询未返回有效页面。'))
                return
            }
            const type = response.headers['content-type'] ?? 'text/html'
            void limitedBody(response).then(bytes => new Response(bytes, {
                headers: {'content-type': type}
            })).then(resolve, reject)
        })
        request.on('error', reject)
    })
}

function school(value: string, origin: string) {
    try {
        const url = new URL(value)
        return !url.username && !url.password && (url.origin === origin || auth.includes(url.origin))
    } catch {
        return false
    }
}

function signIn(isolated: Session, start: string, origin: string, parent: BrowserWindow, signal: AbortSignal) {
    signal.throwIfAborted()
    if (parent.isDestroyed() || !school(start, origin)) throw new Error('请重新打开校园查询。')
    const window = new BrowserWindow({
        width: 940, height: 740, parent, modal: true, title: '复旦校园服务验证', autoHideMenuBar: true,
        webPreferences: {session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false}
    })
    window.webContents.setWindowOpenHandler(() => ({action: 'deny'}))
    return new Promise<void>((resolve, reject) => {
        let done = false
        function finish(success: boolean) {
            if (done) return
            done = true
            signal.removeEventListener('abort', cancel)
            if (!window.isDestroyed()) window.destroy()
            if (success) resolve()
            else reject(new Error('校园服务验证已取消或超时，请重试。'))
        }
        function cancel() {
            finish(false)
        }
        window.once('closed', cancel)
        signal.addEventListener('abort', cancel, {once: true})
        window.webContents.on('did-stop-loading', () => {
            if (done || window.isDestroyed()) return
            const value = window.webContents.getURL()
            if (school(value, origin) && new URL(value).origin === origin &&
                (start !== busLists || new URL(value).pathname === new URL(busLists).pathname)) finish(true)
        })
        void window.loadURL(start).catch(error => {
            if (error?.code !== 'ERR_ABORTED') cancel()
        })
    })
}

export async function readCampusText(res: Response) {
    if (!res.ok || !res.body || Number(res.headers.get('content-length')) > 8 * 1024 * 1024) {
        await res.body?.cancel()
        throw new Error('校园服务未返回可读取的数据（HTTP ' + res.status + '）。')
    }
    const bytes = await limitedBody(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]))
    const sample = (res.headers.get('content-type') ?? '') + ' ' + bytes.subarray(0, 1024).toString('latin1')
    const encoding = /charset\s*=\s*["']?gb(?:k|2312|18030)/i.test(sample) ? 'gb18030' : 'utf-8'
    return new TextDecoder(encoding).decode(bytes)
}

export class CampusReader {
    private scope: CampusScope = {}
    private generation = -1
    private readonly readers = new Map<string, Promise<Session>>()
    private readonly controller = new AbortController()

    constructor(private accounts: AccountService) {}

    dispose() {
        this.controller.abort()
        for (const pending of this.readers.values()) void pending.then(async reader => {
            await Promise.all([reader.closeAllConnections(), reader.clearStorageData(), reader.clearCache()])
        }).catch(() => {})
        this.readers.clear()
    }

    private async open(origin: string) {
        const reader = session.fromPartition('campus-' + randomUUID(), {cache: false})
        reader.setPermissionCheckHandler(() => false)
        reader.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
        reader.on('will-download', event => event.preventDefault())
        reader.webRequest.onBeforeRequest((details, callback) => {
            const allowed = school(details.url, origin)
            const sending = details.method !== 'GET' && details.method !== 'HEAD'
            const cross = sending && details.webContentsId === undefined && new URL(details.url).origin !== origin
            callback({cancel: this.controller.signal.aborted || !allowed || cross})
        })
        for (const cookie of this.accounts.pluginBrowserCookies()) {
            if ([origin, ...auth].some(site => new URL(site).hostname === new URL(cookie.url).hostname ||
                cookie.domain && new URL(site).hostname.endsWith(cookie.domain))) await reader.cookies.set(cookie)
        }
        return reader
    }

    private async direct(value: string, body: string | undefined, headers: Record<string, string>,
                         parent: BrowserWindow, signal: AbortSignal) {
        const url = new URL(value)
        if (url.origin === 'http://10.64.130.6') {
            if (body !== undefined || !['/', '/daystatus.asp'].includes(url.pathname)) {
                throw new Error('无效的教室查询。')
            }
            return readClassroom(url.pathname, url.searchParams, signal)
        }
        const origin = url.origin
        let pending = this.readers.get(origin)
        if (!pending) {
            pending = this.open(origin)
            this.readers.set(origin, pending)
            pending.catch(() => this.readers.delete(origin))
        }
        const reader = await pending
        signal.throwIfAborted()
        let landing = ''
        const send = () => new Promise<Response>((resolve, reject) => {
            signal.throwIfAborted()
            const request = net.request({
                url: value, session: reader, method: body === undefined ? 'GET' : 'POST', headers,
                ...(body === undefined ? {} : {origin}), credentials: 'include',
                referrerPolicy: 'same-origin', cache: 'no-store', redirect: 'manual'
            })
            let pending = true
            let hops = 0
            const deadline = this.accounts.vpn.getState().mode === 'auto' && this.accounts.vpn.getState().connected
                ? setTimeout(() => {
                    finish(new DOMException('直连校园服务超时。', 'TimeoutError'))
                    request.abort()
                }, 12000) : undefined
            function finish(result: Response | Error) {
                if (!pending) return
                pending = false
                clearTimeout(deadline)
                signal.removeEventListener('abort', abort)
                if (result instanceof Error) reject(result)
                else resolve(result)
            }
            function abort() {
                finish(new Error('校园请求已取消。'))
                request.abort()
            }
            request.on('error', finish)
            request.on('abort', () => {
                finish(new Error('校园请求已中断。'))
            })
            request.on('redirect', (_status, _method, location) => {
                if (!school(location, origin)) finish(new Error('已拦截校外跳转。'))
                else if (value === busLists && !busLoginRedirect(location) && !auth.includes(new URL(location).origin)) {
                    finish(new Error('校车服务返回了未识别的跳转。'))
                } else if (++hops > 8) finish(new Error('学校服务重定向次数过多。'))
                else if (body === undefined && new URL(location).origin === origin) {
                    request.followRedirect()
                    return
                } else {
                    landing = location
                    finish(new Response(null, {status: 401}))
                }
                request.abort()
            })
            request.on('response', res => {
                const chunks: Buffer[] = []
                let size = 0
                res.on('error', finish)
                res.on('aborted', () => {
                    finish(new Error('学校未完整返回查询数据。'))
                })
                res.on('end', () => {
                    if (!pending) return
                    const headers = {'content-type': String(res.headers['content-type'] ?? 'text/plain')}
                    if (res.statusCode < 200 || res.statusCode > 599) {
                        finish(new Error('校园响应状态无效。'))
                        return
                    }
                    const bytes = Buffer.concat(chunks)
                    const sample = bytes.toString('utf8', 0, 131072)
                    if (value === busLists && res.statusCode === 200 && busSessionExpired(sample) ||
                        /<input\b[^>]*type\s*=\s*["']?password\b|<title[^>]*>[^<]*(统一身份认证|登录平台)/i.test(sample)) {
                        finish(new Response(null, {status: 401}))
                        return
                    }
                    try {
                        finish(new Response([204, 205, 304].includes(res.statusCode) ? null : bytes,
                            {status: res.statusCode, headers}))
                    } catch {
                        finish(new Error('无法读取校园服务响应。'))
                    }
                })
                res.on('data', chunk => {
                    if (!pending) return
                    size += chunk.length
                    if (size > 8 * 1024 * 1024) {
                        finish(new Error('校园响应超过 8 MiB。'))
                        request.abort()
                    } else chunks.push(chunk)
                })
            })
            signal.addEventListener('abort', abort, {once: true})
            try {
                request.end(body)
            } catch {
                finish(new Error('无法发送校园服务请求。'))
            }
        })
        const initial = await send()
        const needsLogin = (res: Response) => res.status === 401 || res.status === 403
        if (!needsLogin(initial)) return initial
        await initial.body?.cancel()
        const start = value === busLists ? busLists : landing || (url.hostname === 'my.fudan.edu.cn' ? origin + '/' : value)
        await signIn(reader, start, origin, parent, signal)
        if (body && url.hostname === 'ecard.fudan.edu.cn') throw new Error('已完成校园卡验证，请刷新流水。')
        const renewed = await send()
        if (!needsLogin(renewed)) return renewed
        await renewed.body?.cancel()
        throw new Error('校园服务需要验证，请重新登录复旦账号。')
    }

    async query(req: ExternalRequest, parent: BrowserWindow, abort: AbortSignal) {
        const signal = AbortSignal.any([abort, this.controller.signal])
        const username = this.accounts.getState().username
        if (!username) throw new Error('请先登录。')
        const generation = this.accounts.vpn.generation
        if (generation !== this.generation) {
            this.scope = {}
            this.generation = generation
        }
        const scope = this.scope
        const url = campusTarget(req, scope)
        const route = this.accounts.vpn.bindRoute()
        const send = async (target: string, body?: string) => {
            signal.throwIfAborted()
            const headers: Record<string, string> = {Accept: '*/*'}
            if (body !== undefined) {
                headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8'
                if (target !== busLists) headers['X-Requested-With'] = 'XMLHttpRequest'
                if (target.startsWith('https://ecard.fudan.edu.cn/')) {
                    headers.Accept = 'text/xml'
                    headers.Origin = new URL(target).origin
                    headers.Referer = cardIndex
                }
            }
            const response = await route(target, {
                parent, signal, method: body === undefined ? 'GET' : 'POST', headers, body,
                campusOnly: target.startsWith('http://10.64.130.6/')
            }, () => this.direct(target, body, headers, parent, signal))
            const text = await readCampusText(response)
            signal.throwIfAborted()
            if (generation !== this.accounts.vpn.generation) throw new Error('校园连接已更改，请重新查询。')
            if (/<input\b[^>]*type\s*=\s*["']?password\b|<title[^>]*>[^<]*(统一身份认证|登录平台)/i.test(text)) {
                throw new Error('校园服务需要重新登录验证。')
            }
            return text
        }
        let body = req.body as string | undefined
        if (url === 'https://ecard.fudan.edu.cn/epay/consume/query') {
            const csrf = load(await send(cardIndex))('meta[name="_csrf"]').attr('content')
            if (!csrf || csrf.length > 1024) throw new Error('校园卡验证已过期，请先刷新校园卡余额。')
            const params = new URLSearchParams(body)
            params.set('_csrf', csrf)
            body = params.toString()
        }
        const text = await send(url, body)
        let data: string
        try {
            data = campusResult(url, text, scope, username)
        } catch (error) {
            if (error instanceof SyntaxError) throw new Error('学校响应格式变化或登录已失效。')
            throw error
        }
        return {ok: true, status: 200, headers: {'content-type': 'text/plain'}, body: data}
    }
}
