import type {BrowserWindow} from 'electron'
import type {CampusVpnMode, CampusVpnState} from '../shared/plugin-access'
import type {AccountService} from './accounts'
import {busLists, busLoginRedirect} from './campus-bus.ts'
import {VpnSession} from './campus-vpn-session.ts'
import {CampusVpnError, communityTarget, isIdentity, isVpnLogin, portalPage, serviceLogin, type VpnRequest, vpnTarget} from './campus-vpn-transport.ts'

const signedOut = (): CampusVpnState => ({mode: 'off', connected: false, pending: false, checkedAt: null, error: ''})
const loginRequired = '请先在校园网络设置中登录复旦 WebVPN。'
const sessionChanged = '账号或 WebVPN 状态已变化，请重新操作。'
const unreachable = new Set(['ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND',
    'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'])

function connectionFailed(error: unknown) {
    for (let depth = 0; depth < 4 && error && typeof error === 'object'; depth++) {
        if ('code' in error && typeof error.code === 'string' && unreachable.has(error.code)) return true
        if (error instanceof Error && (error.name === 'TimeoutError' ||
            /^net::ERR_(?:NAME_NOT_RESOLVED|CONNECTION_(?:REFUSED|TIMED_OUT)|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED|TIMED_OUT)\b/.test(error.message))) return true
        error = 'cause' in error ? error.cause : null
    }
    return false
}

interface CampusRequest extends VpnRequest {
    campusOnly?: boolean
    parent?: BrowserWindow
}

interface Route {
    state: CampusVpnState
    channel?: 'direct' | 'vpn'
}

export class CampusVpn {
    private readonly accounts: Pick<AccountService, 'getState' | 'sessionEvents'>
    private owner: string | null = null
    private current?: VpnSession
    private state = signedOut()
    private version = 0
    private disposed = false

    constructor(accounts: Pick<AccountService, 'getState' | 'sessionEvents'>) {
        this.accounts = accounts
        this.accounts.sessionEvents.on('change', this.sync)
        this.sync()
    }

    private readonly sync = () => {
        const account = this.accounts.getState()
        const next = !this.disposed && account.status === 'signed-in' && account.username && account.lastLogin
            ? JSON.stringify([account.username, account.lastLogin]) : null
        if (this.owner !== next) {
            this.owner = next
            void this.reset()
        }
    }

    private rotate(state: CampusVpnState) {
        this.version++
        this.state = state
    }

    private async reset(state = signedOut()) {
        const previous = this.current
        this.current = undefined
        this.rotate(state)
        await previous?.close()
    }

    private expired() {
        const error = 'WebVPN 登录已过期，请重新登录。'
        void this.reset({...signedOut(), mode: this.state.mode, community: this.state.community, error, checkedAt: Date.now()})
        return new CampusVpnError(error)
    }

    private ensure(state: CampusVpnState) {
        this.sync()
        if (this.disposed || state !== this.state) throw new CampusVpnError(sessionChanged)
    }

    getState(): CampusVpnState {
        this.sync()
        return {...this.state}
    }

    get generation() {
        this.sync()
        return this.version
    }

    accepts(url: string) {
        return vpnTarget(url) !== null
    }

    async setMode(mode: CampusVpnMode, community?: boolean) {
        if (mode === 'off') return this.logout()
        if (mode !== 'auto' && mode !== 'force') throw new CampusVpnError('无效的 WebVPN 模式。')
        this.sync()
        if (!this.owner) throw new CampusVpnError('请先登录复旦账号。')
        if (this.state.pending) throw new CampusVpnError('请等待学校认证或检测结束。')
        if (community !== undefined && typeof community !== 'boolean') throw new CampusVpnError('社区网络设置无效。')
        if (mode !== this.state.mode) this.rotate({...this.state, mode, community: community ?? this.state.community ?? true})
        return this.getState()
    }

    async login(parent?: BrowserWindow) {
        return this.verify(true, parent)
    }

    setCommunity(enabled: boolean) {
        this.sync()
        if (this.state.mode === 'off' || this.state.pending) throw new CampusVpnError(loginRequired)
        if (!!this.state.community !== enabled) this.rotate({...this.state, community: enabled})
        return this.getState()
    }

    async community(url: string, init: RequestInit, direct: () => Promise<Response>) {
        this.sync()
        const state = this.state
        if (!state.community) return direct()
        if (!this.current || !state.connected) throw new CampusVpnError(loginRequired)
        const method = init.method ?? 'GET'
        const target = communityTarget(url, method)
        const headers = new Headers(init.headers)
        const login = url === 'https://auth.fduhole.com/api/login'
        const auth = headers.get('authorization')
        if (!target || (method !== 'GET' && method !== 'POST') ||
            (login ? !!auth || typeof init.body !== 'string' || init.body.length > 16384 : !auth || init.body != null)) {
            throw new CampusVpnError('不支持的旦挞请求。')
        }
        const reply = await this.current.read(target, {
            method, signal: init.signal ?? undefined,
            ...(login ? {body: init.body as string, headers: {'content-type': 'application/json'}} :
                {communityAuthorization: auth!})
        })
        this.ensure(state)
        if ('redirect' in reply) {
            if (isVpnLogin(reply.redirect) || portalPage(reply.redirect)) throw this.expired()
            throw new CampusVpnError('已阻止社区请求重定向。')
        }
        if (reply.portalLogin || reply.signIn) throw this.expired()
        return reply.response
    }

    async check() {
        return this.verify(false)
    }

    private async verify(interactive: boolean, parent?: BrowserWindow) {
        this.sync()
        if (!this.owner) throw new CampusVpnError('请先登录复旦账号。')
        if (this.state.mode === 'off') throw new CampusVpnError('请先启用 WebVPN 自动或强制模式。')
        if (this.state.pending) return this.getState()
        const firstConnection = interactive && !this.current && !this.state.checkedAt
        if (interactive) void this.reset({...signedOut(), mode: this.state.mode, community: this.state.community ?? true})
        const state = this.state
        state.pending = true
        state.error = ''
        try {
            if (interactive) this.current = new VpnSession()
            const ses = this.current
            if (!ses) throw new CampusVpnError(loginRequired)
            if (interactive) await ses.authenticate(parent)
            this.ensure(state)
            const valid = await ses.verify()
            this.ensure(state)
            if (!valid && !interactive) {
                this.expired()
                return this.getState()
            }
            if (!valid) throw new CampusVpnError('未确认 WebVPN 登录，请在学校窗口重新完成认证。')
            state.connected = true
        } catch (error) {
            this.ensure(state)
            state.connected = false
            state.error = error instanceof CampusVpnError ? error.message : '无法验证复旦 WebVPN，请检查网络后重试。'
            if (interactive) {
                const failed = this.current
                this.current = undefined
                await failed?.close()
                this.ensure(state)
                if (firstConnection) {
                    await this.reset({...signedOut(), error: state.error, checkedAt: Date.now()})
                    return this.getState()
                }
            }
        } finally {
            state.checkedAt = Date.now()
            state.pending = false
        }
        this.ensure(state)
        return this.getState()
    }

    async logout() {
        await this.reset()
        return this.getState()
    }

    async dispose() {
        this.disposed = true
        this.accounts.sessionEvents.off('change', this.sync)
        await this.reset()
    }

    async request(url: string, init: CampusRequest, direct: () => Promise<Response>): Promise<Response> {
        return this.bindRoute()(url, init, direct)
    }

    bindRoute() {
        this.sync()
        const route: Route = {state: this.state}
        return (url: string, init: CampusRequest, direct: () => Promise<Response>) => this.send(route, url, init, direct)
    }

    private async send(route: Route, url: string, init: CampusRequest, direct: () => Promise<Response>) {
        const target = vpnTarget(url)
        const method = init.method ?? 'GET'
        if (!target || (method !== 'GET' && method !== 'POST') || (target.classroom && method !== 'GET') ||
            (init.body !== undefined && (method !== 'POST' || typeof init.body !== 'string' || Buffer.byteLength(init.body) > 1048576))) {
            throw new CampusVpnError('未获准的校园服务请求。')
        }
        const {state} = route
        this.ensure(state)
        init.signal?.throwIfAborted()
        const canDirect = state.mode === 'off' || (state.mode === 'auto' && !init.campusOnly && !target.classroom)
        if (route.channel === 'direct' && !canDirect) throw new CampusVpnError(sessionChanged)
        if (canDirect && route.channel !== 'vpn') {
            try {
                const response = await direct()
                this.ensure(state)
                init.signal?.throwIfAborted()
                route.channel = 'direct'
                return response
            } catch (error) {
                this.ensure(state)
                init.signal?.throwIfAborted()
                if (route.channel || state.mode !== 'auto' || !connectionFailed(error)) throw error
            }
        }
        const ses = this.current
        if (!ses || !state.connected) throw new CampusVpnError(state.error || loginRequired)
        for (let attempt = 0; attempt < 2; attempt++) {
            let result = await ses.read(target.href, init)
            if (method === 'GET' && 'redirect' in result && url === 'https://ecard.fudan.edu.cn/epay' &&
                [target.base + 'epay/', target.base + 'epay/myepay/index'].includes(result.redirect)) {
                this.ensure(state)
                result = await ses.read(result.redirect, init)
            }
            this.ensure(state)
            init.signal?.throwIfAborted()
            let loginUrl = serviceLogin(target.href, target.base)
            if ('redirect' in result) {
                if (isVpnLogin(result.redirect) || portalPage(result.redirect)) throw this.expired()
                if (url === busLists && busLoginRedirect(result.redirect, target.base)) loginUrl = target.href
                else if (isIdentity(result.redirect)) loginUrl = result.redirect
                else if (url !== busLists && result.redirect.startsWith(target.base) && /\/(?:login|sso|auth)(?:[\/?#.]|$)/i.test(result.redirect)) {
                    loginUrl = result.redirect
                } else throw new CampusVpnError('已拦截未获准的校园服务跳转。')
            } else if (result.portalLogin) {
                throw this.expired()
            } else if (!result.signIn && result.response.status !== 401) {
                route.channel = 'vpn'
                return result.response
            }
            if (target.classroom || attempt || !init.parent || init.parent.isDestroyed() || state.pending) break
            state.pending = true
            try {
                await ses.authenticate(init.parent, {url: loginUrl, base: target.base, signal: init.signal})
                this.ensure(state)
                if (url === 'https://ecard.fudan.edu.cn/epay/consume/query') {
                    throw new CampusVpnError('校园卡已重新验证，请重新查询消费记录。')
                }
            } finally {
                state.pending = false
            }
        }
        throw new CampusVpnError('校内服务还需要单独认证，请在应用窗口中重新发起查询。')
    }
}
