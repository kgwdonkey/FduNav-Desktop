import {randomUUID} from 'node:crypto'
import {BrowserWindow, session} from 'electron'
import {CampusVpnError, exchange, loginAllowed, portal, portalPage, type VpnRequest} from './campus-vpn-transport.ts'

export class VpnSession {
    private readonly browser = session.fromPartition(`fdunav-vpn-${randomUUID()}`, {cache: false})
    private readonly ready = this.browser.setProxy({mode: 'direct'})
    private readonly controller = new AbortController()
    private readonly requests = new Map<string, number>()
    private window?: BrowserWindow
    private target?: string

    constructor() {
        this.browser.setPermissionRequestHandler((_contents, _permission, callback) => {
            callback(false)
        })
        this.browser.setPermissionCheckHandler(() => false)
        this.browser.on('will-download', event => {
            event.preventDefault()
        })
        this.browser.webRequest.onBeforeRequest((info, callback) => {
            const interactive = this.window && !this.window.isDestroyed() &&
                info.webContentsId === this.window.webContents.id && loginAllowed(info.url, this.target)
            const requested = !info.webContentsId && this.requests.has(info.url)
            callback({cancel: this.controller.signal.aborted || !(interactive || requested)})
        })
    }

    async read(url: string, input: VpnRequest) {
        await this.ready
        const signals = [this.controller.signal, AbortSignal.timeout(30_000)]
        if (input.signal) signals.push(input.signal)
        this.requests.set(url, (this.requests.get(url) ?? 0) + 1)
        try {
            return await exchange(this.browser, url, input, AbortSignal.any(signals))
        } catch (error) {
            if (error instanceof CampusVpnError) throw error
            throw new CampusVpnError('无法读取复旦 WebVPN 响应。')
        } finally {
            const count = (this.requests.get(url) ?? 1) - 1
            if (count) this.requests.set(url, count)
            else this.requests.delete(url)
        }
    }

    async verify() {
        let url = portal + '/'
        for (let step = 0; step < 4; step++) {
            const result = await this.read(url, {})
            if ('response' in result) return result.response.ok && result.portalReady && !result.signIn
            if (!portalPage(result.redirect)) return false
            url = result.redirect
        }
        return false
    }

    async authenticate(parent?: BrowserWindow, service?: {url: string, base: string, signal?: AbortSignal}) {
        await this.ready
        const initial = service?.url ?? portal + '/login?cas_login=true'
        const signal = service?.signal ? AbortSignal.any([this.controller.signal, service.signal]) : this.controller.signal
        if (this.window || signal.aborted || parent?.isDestroyed() || !loginAllowed(initial, service?.base)) {
            throw new CampusVpnError('无法启动学校认证，请稍后重试。')
        }
        const win = new BrowserWindow({
            width: 980, height: 760, autoHideMenuBar: true, title: '复旦大学 WebVPN · 统一身份认证',
            ...(parent ? {parent, modal: true} : {}),
            webPreferences: {
                session: this.browser, nodeIntegration: false, sandbox: true, contextIsolation: true,
                webviewTag: false, devTools: false, webSecurity: true
            }
        })
        this.window = win
        this.target = service?.base
        win.setMenu(null)
        try {
            await new Promise<void>((resolve, reject) => {
                let done = false
                const finish = (message?: string) => {
                    if (done) return
                    done = true
                    clearTimeout(timer)
                    signal.removeEventListener('abort', cancel)
                    parent?.removeListener('closed', cancel)
                    if (message) reject(new CampusVpnError(message))
                    else resolve()
                }
                const cancel = () => {
                    finish('已取消学校认证。')
                }
                const timer = setTimeout(() => {
                    finish('学校认证超时，请重新登录。')
                }, 5 * 60_000)
                signal.addEventListener('abort', cancel, {once: true})
                parent?.once('closed', cancel)
                win.once('closed', cancel)
                win.on('page-title-updated', event => {
                    event.preventDefault()
                })
                const contents = win.webContents
                contents.setWindowOpenHandler(() => ({action: 'deny'}))
                contents.on('render-process-gone', () => {
                    finish('学校认证窗口异常关闭。')
                })
                contents.on('will-frame-navigate', event => {
                    if (loginAllowed(event.url, service?.base)) return
                    event.preventDefault()
                    if (event.isMainFrame) finish('已拦截未获准的学校认证跳转。')
                })
                contents.on('will-redirect', (event, url, _inPlace, mainFrame) => {
                    if (loginAllowed(url, service?.base)) return
                    event.preventDefault()
                    if (mainFrame) finish('已拦截未获准的学校认证跳转。')
                })
                contents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
                    if (mainFrame && code !== -3) finish('无法载入学校认证页面，请检查网络。')
                })
                const loaded = () => {
                    if (done || win.isDestroyed() || contents.isLoading()) return
                    const url = contents.getURL()
                    if (service ? url.startsWith(service.base) && !/\/(?:login|sso|auth)(?:[\/?#.]|$)/i.test(url) : portalPage(url)) {
                        finish()
                    }
                }
                contents.on('did-stop-loading', loaded)
                contents.on('did-navigate-in-page', loaded)
                void win.loadURL(initial).catch(error => {
                    if (error?.code !== 'ERR_ABORTED') finish('无法打开学校认证页面，请检查网络。')
                })
            })
        } finally {
            this.window = undefined
            this.target = undefined
            if (!win.isDestroyed()) win.destroy()
        }
    }

    async close() {
        this.controller.abort()
        if (this.window && !this.window.isDestroyed()) this.window.destroy()
        this.requests.clear()
        await Promise.allSettled([this.browser.closeAllConnections(), this.browser.clearAuthCache(), this.browser.clearData()])
    }
}
