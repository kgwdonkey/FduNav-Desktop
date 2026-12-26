import type {BrowserOptions, CaptureOptions, ExternalRequest, MediaOpenOptions} from '../shared/plugin-access'
import {randomUUID} from 'node:crypto'
import {Readable} from 'node:stream'
import type {BrowserWindow} from 'electron'
import type {PluginManifest} from '../shared/plugins'
import {pluginOrigin} from '../shared/plugins'
import type {AccountService} from './accounts'
import type {CampusAuthService} from './campus-auth'
import {forumImageExtension, isForumRead, parseResponseBody} from './plugin-resources'
import {checkedTarget, isFduholeHost, isFudanHost} from './plugin-hosts'
import {pickResponseHeaders, responseHeaderNames} from './plugin-headers'
import {openBrowser} from './plugin-browser'
import {limitedBody, network, timeout, withinDeadline} from './plugin-network'
import {createMediaGrant} from './plugin-media'
import {CampusReader} from './campus-reader'

export function createPluginAccess(accounts: AccountService, forum: CampusAuthService,
                                   current: (id: string) => PluginManifest) {
    const active = new Map<string, { controller: AbortController; check: () => void; parent: BrowserWindow | null }>()
    const windows = new Map<string, Awaited<ReturnType<typeof openBrowser>>>()
    const readers = new Map<string, {manifest: PluginManifest; reader: CampusReader}>()
    let vpnOwner: PluginManifest | undefined
    const revoke = (id: string) => {
        readers.get(id)?.reader.dispose()
        readers.delete(id)
        if (vpnOwner?.id === id) {
            vpnOwner = undefined
            void accounts.vpn.logout()
        }
    }
    const sessionKey = () => {
        const account = accounts.getState()
        return JSON.stringify([account.username, account.status, account.lastLogin])
    }
    let previous = sessionKey()
    const invalidate = () => {
        const owner = sessionKey()
        for (const manifest of [...readers.values()].map(item => item.manifest).concat(vpnOwner ?? [])) {
            try {
                if (owner !== previous || current(manifest.id) !== manifest) revoke(manifest.id)
            } catch {
                revoke(manifest.id)
            }
        }
        previous = owner
        for (const item of active.values()) {
            try {
                item.check()
            } catch {
                item.controller.abort()
            }
        }
    }
    async function manageConnection(manifest: PluginManifest, parent: BrowserWindow | null, input: unknown) {
        if (manifest.apiVersion !== 2 || !manifest.campusAccess?.includes('vpn') ||
            !parent || parent.isDestroyed()) throw new Error('请在已声明校园网连接管理权限的插件窗口操作。')
        const command = input as Partial<import('../shared/plugin-access').CampusVpnCommand> | null
        if (command?.action === 'status') return accounts.vpn.getState()
        const account = accounts.getState()
        if (!account.username || account.status !== 'signed-in') throw new Error('请先登录复旦账号。')
        if (vpnOwner && vpnOwner !== manifest) throw new Error('已有其他插件管理校园网连接。')
        if (command?.action === 'community' && typeof command.enabled === 'boolean' && vpnOwner === manifest) {
            return accounts.vpn.setCommunity(command.enabled)
        }
        if (command?.action === 'mode' && command.mode && ['off', 'auto', 'force'].includes(command.mode)) {
            vpnOwner = manifest
            try {
                return await accounts.vpn.setMode(command.mode, command.community)
            } finally {
                if (accounts.vpn.getState().mode === 'off' && vpnOwner === manifest) vpnOwner = undefined
            }
        }
        if (command?.action === 'mode') throw new Error('校园网连接操作无效。')
        if (vpnOwner !== manifest) throw new Error('请先选择校园网连接方式。')
        try {
            switch (command?.action) {
                case 'login': return await accounts.vpn.login(parent)
                case 'check': return await accounts.vpn.check()
                case 'logout': return await accounts.vpn.logout()
                default: throw new Error('校园网连接操作无效。')
            }
        } finally {
            if (accounts.vpn.getState().mode === 'off' && vpnOwner === manifest) vpnOwner = undefined
        }
    }

    function campusRead(manifest: PluginManifest, parent: BrowserWindow | null, req: ExternalRequest, signal: AbortSignal) {
        if (manifest.apiVersion !== 2 || !manifest.campusAccess?.includes('read') ||
            !parent || parent.isDestroyed()) throw new Error('未授权校园只读查询。')
        const account = accounts.getState()
        if (!account.username || account.status !== 'signed-in') throw new Error('请先登录复旦账号。')
        let entry = readers.get(manifest.id)
        if (!entry || entry.manifest !== manifest) {
            entry?.reader.dispose()
            entry = {manifest, reader: new CampusReader(accounts)}
            readers.set(manifest.id, entry)
        }
        return withinDeadline(entry.reader.query(req, parent, signal), signal)
    }

    accounts.sessionEvents.on('change', invalidate)
    return {
        async dispose() {
            accounts.sessionEvents.off('change', invalidate)
            for (const item of active.values()) item.controller.abort()
            for (const item of readers.values()) item.reader.dispose()
            readers.clear()
            await accounts.vpn.dispose()
        },
        cancelPlugin(id: string) {
            revoke(id)
            for (const [key, item] of active) if (key.startsWith(id + ':')) item.controller.abort()
        },
        cancelWindow(parent: BrowserWindow) {
            for (const item of active.values()) if (item.parent === parent) item.controller.abort()
        },
        invalidate, async invoke(id: string, action: string, input: unknown, parent: BrowserWindow | null) {
            const manifest = current(id)

            const account = accounts.getState()
            const owner = JSON.stringify([account.username, account.status, account.lastLogin])
            const usesForum = action === 'auth.status' && input === 'campus-forum' ||
                action === 'net.fetch' && (input as ExternalRequest | null)?.auth === 'campus-forum'
            const forumSession = usesForum && account.username
                ? {username: account.username, version: forum.sessionVersion(account.username)} : null
            const controller = new AbortController()

            function check() {
                controller.signal.throwIfAborted()
                const state = accounts.getState()
                if (forumSession && forum.sessionVersion(forumSession.username) !== forumSession.version) throw new Error('校内社区账号状态已变化')
                if (parent?.isDestroyed() || current(id) !== manifest || JSON.stringify([state.username, state.status, state.lastLogin]) !== owner) throw new Error('插件或账号授权已变更')
            }

            function reserve(key: string) {
                if (active.size >= 64 || active.has(key) || [...active.keys()].filter(value => value.startsWith(id + ':')).length >= 8) throw new Error('请求重复或超过并发上限')
                active.set(key, {controller, check, parent})
            }

            function browserWindow(sessionId: unknown) {
                if (typeof sessionId !== 'string' || !sessionId) throw new Error('窗口标识无效')
                const key = id + ':browser:' + sessionId
                const win = active.get(key)?.parent === parent ? windows.get(key) : undefined
                if (!win) throw new Error('窗口不存在')
                return win
            }

            if (action === 'campus.vpn') {
                const result = await manageConnection(manifest, parent, input)
                check()
                return result
            }
            if (action === 'auth.status') {
                if (input !== 'fudan-uis' && input !== 'campus-forum') throw new Error('身份源无效')
                if (input === 'fudan-uis') return {
                    signedIn: account.status === 'signed-in',
                    status: account.status,
                    account: account.username
                }
                if (account.status !== 'signed-in' || !account.username) return {
                    signedIn: false,
                    status: 'missing',
                    account: null
                }
                const state = await forum.state(account.username)
                check()
                return {signedIn: state.loggedIn, status: state.status, account: state.email}
            }
            if (action === 'media.open') {
                const options = input as Partial<MediaOpenOptions> | null
                const target = options && typeof options.url === 'string' ? checkedTarget(options.url, [new URL(options.url).origin]) : null
                if (!target) throw new Error('媒体地址无效')
                let auth: 'fudan-uis' | undefined
                if (options?.auth !== undefined) {
                    if (options.auth !== 'fudan-uis' || !isFudanHost(target.hostname)) throw new Error('媒体身份源无效')
                    if (!account.username || account.status !== 'signed-in') throw new Error('请先登录')
                    auth = 'fudan-uis'
                }
                const grant = createMediaGrant(id, target.href, auth)
                return {src: pluginOrigin(id) + '/__media/' + grant.token, expiresAt: grant.expires}
            }
            if (action === 'browser.waitForReturn' || action === 'browser.open' &&
                input && typeof input === 'object' && 'sessionId' in input) {
                if (!input || typeof input !== 'object' || !('sessionId' in input) || typeof input.sessionId !== 'string' ||
                    !('url' in input) || typeof input.url !== 'string' || Object.keys(input).length !== 2) {
                    throw new Error('复用窗口只接受窗口标识和地址')
                }
                const win = browserWindow(input.sessionId)
                if (action === 'browser.waitForReturn') {
                    await win.waitForReturn(input.url)
                    check()
                    return
                }
                await win.navigate(input.url)
                check()
                return {sessionId: input.sessionId}
            }
            if (action === 'browser.open') {
                if (!parent) throw new Error('打开交互页面需要窗口。')
                const options = input as BrowserOptions
                const sessionId = randomUUID()
                const key = id + ':browser:' + sessionId
                reserve(key)
                const remove = () => {
                    active.delete(key);
                    windows.delete(key)
                    controller.abort()
                }
                try {
                    const win = await openBrowser(options, options.allowedOrigins, parent, accounts, controller.signal, check, remove)
                    if (!active.has(key)) throw new Error('窗口已关闭')
                    windows.set(key, win)
                    return {sessionId}
                } catch (error) {
                    remove();
                    throw error
                }
            }
            if (action === 'browser.capture' || action === 'browser.close') {
                const payload = input as { sessionId?: unknown; options?: CaptureOptions } | null
                const win = browserWindow(action === 'browser.close' ? input : payload?.sessionId)
                if (action === 'browser.close') return win.close()
                if (!payload?.options) throw new Error('网页捕获参数无效')
                return win.capture(payload.options)
            }
            if (action === 'net.abort') {
                if (typeof input !== 'string') throw new Error('请求标识无效')
                const request = active.get(id + ':net:' + input)
                if (request?.parent === parent) request.controller.abort()
                return
            }
            if (action !== 'net.fetch') throw new Error('未知访问请求')
            const req = input as ExternalRequest
            const auth: unknown = req.auth
            if (auth !== undefined && auth !== 'fudan-uis' && auth !== 'campus-forum') throw new Error('身份源无效')
            const hosts = [new URL(req.url).origin]
            const url = checkedTarget(req.url, hosts)
            const duration = req.campus === true ? timeout(req.timeoutMs, 90000, 180000) : timeout(req.timeoutMs)
            const requestId = req.requestId ?? randomUUID()
            if (typeof requestId !== 'string' || !/^[a-z0-9_-]{1,80}$/i.test(requestId)) throw new Error('请求标识无效')
            const key = id + ':net:' + requestId
            reserve(key)
            const cancel = () => {
                controller.abort();
            }
            parent?.once('closed', cancel)
            const timer = setTimeout(cancel, duration)
            const signal = controller.signal
            try {
                if (req.campus !== undefined) {
                    const result = await campusRead(manifest, parent, req, signal)
                    check()
                    return result
                }
                if (req.sessionId !== undefined) {
                    const result = await browserWindow(req.sessionId).read(req, signal)
                    check()
                    return result
                }
                if (req.auth === undefined) {
                    const result = await network(req, hosts, signal)
                    check()
                    return result
                }
                if (!account.username || account.status !== 'signed-in') throw new Error('请先登录')
                const names = responseHeaderNames(req.responseHeaders)
                if (req.auth === 'campus-forum') {
                    if ((req.method ?? 'GET') !== 'GET' || req.body !== undefined) throw new Error('社区会话只支持读取。')
                    if (req.headers !== undefined) throw new Error('身份资源不支持自定义请求头')
                    if (['dataUrl', 'base64'].includes(req.responseType ?? '')) {
                        if (!isFduholeHost(url.hostname) || !forumImageExtension.test(url.pathname)) throw new Error('身份资源未获准')
                        const response = await withinDeadline(forum.getForum(account.username, url, duration, signal), signal)
                        check()
                        const type = (response.headers.get('content-type') ?? '').split(';')[0].toLowerCase()
                        const headers = pickResponseHeaders(Object.fromEntries(response.headers), names)
                        headers['content-type'] = type
                        if (!response.ok || !response.body) {
                            await response.body?.cancel()
                            return {
                                status: response.status,
                                ok: response.ok,
                                headers,
                                body: null
                            }
                        }
                        const bytes = await limitedBody(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]))
                        check()
                        if (!/^image\/(png|jpeg|gif|webp|avif|svg\+xml)$/.test(type)) throw new Error('仅支持静态图片类型')
                        const encoded = bytes.toString('base64')
                        return {
                            status: response.status, ok: true, headers,
                            body: req.responseType === 'base64' ? encoded : 'data:' + type + ';base64,' + encoded
                        }
                    }
                    if (req.responseType !== undefined && req.responseType !== 'json') throw new Error('身份资源仅支持 JSON')
                    if (!isForumRead(url)) throw new Error('身份资源未获准')
                    const response = await withinDeadline(forum.get(account.username, url.pathname.slice(4),
                        Object.fromEntries(url.searchParams), duration, signal), signal)
                    check()
                    const headers = pickResponseHeaders(Object.fromEntries(response.headers), names)
                    headers['content-type'] = 'application/json'
                    if (!response.ok || !response.body) {
                        await response.body?.cancel()
                        return {status: response.status, ok: response.ok, headers, body: null}
                    }
                    const bytes = await limitedBody(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]))
                    check()
                    return {
                        status: response.status,
                        ok: true,
                        headers,
                        body: parseResponseBody(bytes.toString())
                    }
                }
                if (!isFudanHost(url.hostname)) throw new Error('身份资源未获准')
                const read = () => network({
                    ...req,
                    responseType: req.responseType ?? 'text'
                }, hosts, signal, accounts.pluginCookie(url.href))
                let result = await read()
                if (result.status === 401 && (req.method ?? 'GET') === 'GET') {
                    await withinDeadline(accounts.verify(), signal)
                    check()
                    result = await read()
                }
                check()
                return result
            } finally {
                clearTimeout(timer)
                controller.abort()
                parent?.removeListener('closed', cancel)
                active.delete(key)
            }
        }
    }
}
