import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {registerHooks} from 'node:module'
import {test} from 'node:test'

const portal = 'https://webvpn.fudan.edu.cn'
const target = 'https://fdjwgl.fudan.edu.cn/student/for-std/course-table'
const school = portal + '/https/77726476706e69737468656265737421f6f34b8b203c26566b0c88a2d650272058453f/'
const classroom = 'http://10.64.130.6/daystatus.asp?b=H2&day=2026-12-25'
const calls = [], partitions = [], replies = [], windows = []
const success = {text: '<html>常用站点 快速跳转</html>'}
const direct = async () => new Response('direct')
const never = () => assert.fail('unexpected direct request')
const tick = () => new Promise(resolve => setImmediate(resolve))

class MockSession extends EventEmitter {
    webRequest = {onBeforeRequest: handler => this.intercept = handler}
    setPermissionRequestHandler(handler) { this.permissions = handler }
    setPermissionCheckHandler(handler) { this.checkPermission = handler }
    async setProxy(settings) {
        assert.deepEqual(settings, {mode: 'direct'})
        await Promise.resolve()
        this.ready = true
    }
    async clearData() { this.cleared = true }
    async closeAllConnections() { this.closed = true }
    async clearAuthCache() { this.clearedAuth = true }
    allowed(url, webContentsId) {
        let allowed
        this.intercept({url, webContentsId}, result => allowed = !result.cancel)
        return allowed
    }
}

class MockWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
        id: windows.length + 1, isLoading: () => false,
        setWindowOpenHandler: handler => this.open = handler,
        getURL: () => this.url
    })
    constructor(options) {
        super()
        this.options = options
        this.session = options.webPreferences.session
        windows.push(this)
    }
    setMenu() {}
    async loadURL(url) {
        assert.equal(this.session.ready, true)
        assert.equal(this.session.allowed(url, this.webContents.id), true)
        this.url = url
    }
    navigate(url) {
        this.url = url
        this.webContents.emit('did-stop-loading')
    }
    isDestroyed() { return !!this.destroyed }
    destroy() { this.destroyed = true; this.emit('closed') }
}

globalThis.vpnElectron = {
    BrowserWindow: MockWindow,
    session: {fromPartition(name, options) {
        assert.match(name, /^fdunav-vpn-/)
        assert.deepEqual(options, {cache: false})
        assert.ok(!partitions.some(s => s.name === name))
        const ses = Object.assign(new MockSession(), {name})
        partitions.push(ses)
        return ses
    }},
    net: {request(options) {
        assert.equal(options.session.ready, true)
        assert.equal(options.session.allowed(options.url), true)
        assert.equal(options.credentials, 'include')
        assert.equal(options.redirect, 'manual')
        const request = new EventEmitter()
        request.abort = () => { request.aborted = true; request.emit('close') }
        request.end = body => {
            calls.push({...options, request, body})
            const reply = replies.shift()
            assert.ok(reply, 'unexpected VPN request')
            if (reply.hold) return
            queueMicrotask(() => {
                if (request.aborted) return
                if (reply.redirect) return request.emit('redirect', 302, 'GET', reply.redirect)
                if (reply.error) return request.emit('error', new Error(reply.error))
                const response = Object.assign(new EventEmitter(), {statusCode: reply.status ?? 200, headers: reply.headers ?? {}})
                request.emit('response', response)
                response.emit('data', Buffer.from(reply.text ?? 'body'))
                response.emit('end')
                request.emit('close')
            })
        }
        return request
    }}
}

const hook = registerHooks({resolve(specifier, context, next) {
    if (specifier !== 'electron') return next(specifier, context)
    return {url: 'data:text/javascript,export const {BrowserWindow,session,net}=globalThis.vpnElectron', shortCircuit: true}
}})
const {CampusVpn} = await import('../src/main/campus-vpn.ts')
hook.deregister()

function setup() {
    const account = {username: 'fixture', status: 'signed-in', lastLogin: 'session-1'}
    const sessionEvents = new EventEmitter()
    const vpn = new CampusVpn({getState: () => account, sessionEvents})
    return {vpn, sessionEvents, account}
}

async function connect(mode = 'force') {
    const context = setup()
    const {vpn} = context
    await vpn.setMode(mode)
    const login = vpn.login()
    await tick()
    const win = windows.at(-1)
    assert.equal(win.url, portal + '/login?cas_login=true')
    assert.equal(win.options.webPreferences.sandbox, true)
    assert.equal(win.options.webPreferences.nodeIntegration, false)
    assert.equal(win.options.webPreferences.contextIsolation, true)
    assert.deepEqual(win.open(), {action: 'deny'})
    assert.equal(win.session.checkPermission(), false)
    assert.equal(win.session.allowed('https://id.fudan.edu.cn/authserver/login', win.webContents.id), true)
    assert.equal(win.session.allowed('https://other.example/', win.webContents.id), false)
    assert.equal(win.session.allowed(portal + '/https/other/', win.webContents.id), false)
    assert.equal((await vpn.check()).pending, true)
    replies.push(success)
    win.navigate(portal + '/')
    assert.equal((await login).connected, true)
    assert.equal(win.destroyed, true)
    return {...context, ses: win.session}
}

test('本应用默认接入树洞与课评四个服务，保留令牌刷新和图片读取语义，支持单独关闭', async () => {
    const {vpn} = await connect()
    const forum = 'https://forum.fduhole.com/api/holes?offset=0&size=10'
    const headers = {Authorization: 'Bearer fixture-token', Cookie: 'must-not-forward'}
    assert.equal(vpn.getState().community, true)
    replies.push({text: '{}'})
    await vpn.community('https://auth.fduhole.com/api/login', {method: 'POST', body: '{}'}, never)
    assert.equal(calls.at(-1).headers.authorization, undefined)
    assert.equal(calls.at(-1).body, '{}')
    for (const [url, method] of [[forum,'GET'], ['https://auth.fduhole.com/api/refresh','POST'],
        ['https://danke.fduhole.com/api/v3/course_groups/search?name=A','GET'],
        ['https://image.fduhole.com/fixture/image.png','GET']]) {
        replies.push({text: 'sample', status: url === forum ? 401 : 200})
        const response = await vpn.community(url, {method, headers}, never)
        assert.equal(response.status, url === forum ? 401 : 200)
        assert.equal(calls.at(-1).headers.authorization, 'Bearer fixture-token')
        assert(!calls.at(-1).headers.cookie)
        assert.equal(new URL(calls.at(-1).url).origin, portal)
    }
    for (const url of ['https://forum.fduhole.com/api/admin', 'https://example.com/', 'https://image.fduhole.com.evil.invalid/a',
        'https://github.com/CPJiNan/FduNav-Desktop', 'https://evil.fduhole.com/a', 'https://forum.fduhole.com/api/holes/3#x']) {
        await assert.rejects(vpn.community(url,{headers},never), /不支持/)
    }
    replies.push({redirect:'https://image.fduhole.com/other'})
    await assert.rejects(vpn.community(forum,{headers},never), /重定向/)
    vpn.setCommunity(false)
    assert.equal(await (await vpn.community(forum, {headers}, direct)).text(), 'direct')
    vpn.setCommunity(true)
    await vpn.logout()
    assert(!vpn.getState().community)
    assert.equal(await (await vpn.community(forum, {headers}, direct)).text(), 'direct')
    assert.throws(() => vpn.setCommunity(true), /登录/)
    await vpn.dispose()
})

test('scope rejects host aliases, traversal, credentials and the general proxy endpoint', async () => {
    const {vpn} = setup()
    for (const address of [target, classroom, 'http://10.64.130.6/', 'https://my.fudan.edu.cn/']) assert.ok(vpn.accepts(address))
    for (const address of ['https://my.fudan.edu.cn.evil.invalid/', 'https://user@my.fudan.edu.cn/',
        'https://my.fudan.edu.cn:9999/', 'https://my.fudan.edu.cn/%2e%2e/x', 'https://my.fudan.edu.cn//host',
        'http://10.64.130.6/private', 'http://10.64.130.6/?url=bad', 'http://10.64.130.7/',
        'https://10.64.130.6/', 'https://forum.fduhole.com/', 'https://id.fudan.edu.cn/', portal, target + '#x']) {
        assert.equal(vpn.accepts(address), false)
        await assert.rejects(vpn.request(address, {}, never), /未获准/)
    }
    await assert.rejects(vpn.request(classroom, {method: 'POST'}, never), /未获准/)
    await assert.rejects(vpn.setMode('anything'), /无效/)
    assert.equal(await (await vpn.request(target, {}, direct)).text(), 'direct')
    await vpn.setMode('force')
    await assert.rejects(vpn.request(target, {}, never), /登录复旦 WebVPN/)
    await vpn.dispose()
})

test('force mode translates only approved services and strips private headers both ways', async () => {
    const {vpn, ses} = await connect()
    replies.push({headers: {'set-cookie': ['redacted'], 'content-type': 'application/json', location: 'redacted'}, text: '{"data":1}'})
    const response = await vpn.request(target, {headers: {Cookie: 'example', Authorization: 'redacted', Accept: 'text/html'}}, never)
    assert.equal(calls.at(-1).url, school + 'student/for-std/course-table')
    assert.equal(calls.at(-1).session, ses)
    assert.deepEqual(calls.at(-1).headers, {accept: 'text/html'})
    assert.deepEqual([...response.headers], [['content-type', 'application/json']])
    assert.deepEqual(await response.json(), {data: 1})
    replies.push({text: 'data'})
    await vpn.request(classroom, {campusOnly: true}, never)
    assert.equal(calls.at(-1).url, portal + '/http/77726476706e69737468656265737421a1a70fca737e39032e46df/daystatus.asp?b=H2&day=2026-12-25')
    await vpn.setMode('off')
    assert.ok(ses.closed && ses.clearedAuth && ses.cleared)
    assert.equal(vpn.getState().connected, false)
    await vpn.dispose()
})

test('automatic mode preserves direct responses and only retries network failures', async () => {
    const {vpn} = await connect('auto')
    assert.equal(await (await vpn.request(target, {}, direct)).text(), 'direct')
    assert.equal((await vpn.request(target, {}, async () => new Response(null, {status: 403}))).status, 403)
    const tls = new Error('net::ERR_CERT_INVALID')
    await assert.rejects(vpn.request(target, {}, async () => { throw tls }), tls)
    const failure = new Error('transport', {cause: new TypeError('fetch failed', {cause: {code: 'ENOTFOUND'}})})
    for (const error of [failure, new Error('net::ERR_CONNECTION_TIMED_OUT')]) {
        replies.push({text: 'proxy'})
        assert.equal(await (await vpn.request(target, {}, async () => { throw error })).text(), 'proxy')
    }
    replies.push({})
    await vpn.request(classroom, {campusOnly: true}, never)
    await vpn.dispose()
})

test('isolated WebVPN authentication rejects unapproved navigation, cancellation and stale sessions', async () => {
    const {vpn, sessionEvents, account} = setup()
    await vpn.setMode('auto')
    const login = vpn.login()
    await tick()
    let prevented = false
    const win = windows.at(-1)
    win.webContents.emit('will-redirect', {preventDefault: () => prevented = true}, 'https://other.example/', false, true)
    assert.match((await login).error, /拦截/)
    assert.ok(prevented && win.destroyed && win.session.cleared)
    assert.equal(vpn.getState().mode, 'off')
    assert.equal(await (await vpn.request(target, {}, direct)).text(), 'direct')
    await vpn.setMode('auto')
    const second = vpn.login()
    await tick()
    const active = windows.at(-1)
    account.lastLogin = 'session-2'
    sessionEvents.emit('change')
    await assert.rejects(second, /已变化/)
    assert.ok(active.destroyed && active.session.cleared)
    assert.equal(vpn.getState().mode, 'off')
    await vpn.dispose()
    assert.equal(sessionEvents.listenerCount('change'), 0)
})

test('login portal must be verified and expired sessions never send the data request directly', async () => {
    const {vpn} = await connect()
    const generation = vpn.generation
    replies.push({redirect: 'https://different.invalid/?ticket=redacted'})
    await assert.rejects(vpn.request(target, {}, never), /未获准/)
    replies.push({redirect: portal + '/login'})
    await assert.rejects(vpn.request(target, {}, never), /已过期/)
    assert.equal(vpn.getState().connected, false)
    assert.ok(vpn.generation > generation)
    assert.equal((await vpn.check()).connected, false)
    const attempt = vpn.login()
    await tick()
    replies.push({text: '<html><title>资源访问控制系统</title><input type="password"></html>'})
    windows.at(-1).navigate(portal + '/')
    assert.equal((await attempt).connected, false)
    await vpn.dispose()
})

test('school SSO only permits observed identity hosts and the selected translated site', async () => {
    const {vpn} = await connect()
    const generation = vpn.generation
    const parent = Object.assign(new EventEmitter(), {isDestroyed: () => false})
    replies.push({redirect: 'https://id.fudan.edu.cn/authserver/login'}, {text: 'course'})
    const read = vpn.request(target, {parent}, never)
    await tick()
    const win = windows.at(-1)
    assert.equal(win.options.parent, parent)
    assert.equal(win.session.allowed(school + 'student/home', win.webContents.id), true)
    assert.equal(win.session.allowed(portal + '/https/other/', win.webContents.id), false)
    win.navigate(school + 'student/home')
    assert.equal(await (await read).text(), 'course')
    assert.equal(vpn.getState().pending, false)
    assert.equal(vpn.generation, generation)
    await vpn.dispose()
})

test('bound campus card reads never move CSRF data across routes or VPN login generations', async () => {
    const {vpn} = await connect('auto')
    const meta = 'https://ecard.fudan.edu.cn/epay/consume/index'
    const query = 'https://ecard.fudan.edu.cn/epay/consume/query'
    const post = {method: 'POST', body: '_csrf=fixture'}
    const fail = async () => { throw new Error('net::ERR_CONNECTION_REFUSED') }
    const pinnedDirect = vpn.bindRoute()
    await pinnedDirect(meta, {}, direct)
    const count = calls.length
    await assert.rejects(pinnedDirect(query, post, fail), /REFUSED/)
    assert.equal(calls.length, count)
    const pinnedProxy = vpn.bindRoute()
    replies.push({}, {})
    await pinnedProxy(meta, {}, fail)
    await pinnedProxy(query, post, never)
    assert.equal(calls.length, count + 2)
    const generation = vpn.generation
    await vpn.setMode('force')
    assert.ok(vpn.generation > generation)
    await assert.rejects(pinnedProxy(query, post, never), /已变化/)
    await assert.rejects(pinnedDirect(query, post, never), /已变化/)
    const fresh = vpn.bindRoute()
    replies.push({})
    await fresh(meta, {}, never)
    const login = vpn.login()
    await tick()
    replies.push(success)
    windows.at(-1).navigate(portal + '/')
    assert.ok((await login).connected)
    await assert.rejects(fresh(query, post, never), /已变化/)
    await vpn.dispose()
})

test('card service authentication requires fresh request data, stale POST is not replayed', async () => {
    const {vpn} = await connect()
    const parent = Object.assign(new EventEmitter(), {isDestroyed: () => false})
    const count = calls.length
    replies.push({redirect: 'https://id.fudan.edu.cn/authserver/login'})
    const read = vpn.request('https://ecard.fudan.edu.cn/epay/consume/query', {
        parent, method: 'POST', body: '_csrf=fixture'
    }, never)
    await tick()
    windows.at(-1).navigate(calls.at(-1).url.replace('/query', '/index'))
    await assert.rejects(read, /重新查询/)
    assert.equal(calls.length, count + 1)
    assert.equal(vpn.getState().pending, false)
    await vpn.dispose()
})

test('same-source pagination and campus card requests retain only host-derived routing details', async () => {
    const {vpn} = await connect()
    const base = 'https://elearning.fudan.edu.cn/api/v1/courses'
    replies.push({text: '[]'})
    await vpn.request(base, {}, never)
    const proxied = calls.at(-1).url
    replies.push({headers: {link: '<' + proxied + '?page=2>; rel="next"'}})
    const next = await vpn.request(base, {}, never)
    assert.equal(next.headers.get('link'), '<' + base + '?page=2>; rel="next"')
    replies.push({headers: {link: '<https://other.invalid/api/v1/courses>; rel="next"'}})
    await assert.rejects(vpn.request(base, {}, never))
    replies.push({text: '<xml/>'})
    await vpn.request('https://ecard.fudan.edu.cn/epay/consume/query', {
        method: 'POST', body: 'pageNo=1', headers: {Referer: 'https://other.invalid/', 'Content-Type': 'application/x-www-form-urlencoded'}
    }, never)
    const card = calls.at(-1)
    assert.equal(card.origin, portal)
    assert.equal(card.headers.referer, card.url.replace('/query', '/index'))
    assert.equal(card.body, 'pageNo=1')
    await vpn.dispose()
})

test('in-flight requests abort on account change, and delayed direct replies cannot cross accounts', async () => {
    const {vpn, account, sessionEvents, ses} = await connect('auto')
    replies.push({hold: true})
    const read = vpn.request(classroom, {}, never)
    let resolve
    const direct = vpn.request(target, {}, () => new Promise(r => { resolve = r }))
    await tick()
    sessionEvents.emit('change')
    assert.ok(!ses.cleared)
    account.username = 'fixture2'
    sessionEvents.emit('change')
    resolve(new Response('old data'))
    await Promise.all([assert.rejects(read, /已取消|已变化/), assert.rejects(direct, /已变化/)])
    assert.ok(calls.at(-1).request.aborted && ses.cleared)
    assert.equal(vpn.getState().mode, 'off')
    assert.equal(replies.length, 0)
    await vpn.dispose()
})
