import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {Readable} from 'node:stream'
import {createRequire} from 'node:module'
import {isAbsolute, resolve} from 'node:path'
import {test} from 'node:test'
import {rolldown} from 'rolldown'
import {CookieJar} from 'tough-cookie'

const root = resolve(import.meta.dirname, '..')
const modules = ['accounts', 'campus-vpn-session', 'campus-vpn-transport', 'campus-reader', 'timetable',
    'exam-import', 'library', 'notice-parser', 'plugin-registry', 'elearning', 'research']
const bundle = await rolldown({
    input: 'native-entry',
    platform: 'node',
    external: id => id !== 'native-entry' && !id.startsWith('.') && !isAbsolute(id),
    plugins: [{
        name: 'vpn-integration-fixtures',
        resolveId(id) {
            if (id === 'native-entry') return id
        },
        load(id) {
            if (id === 'native-entry') return modules.map(name =>
                'export * from ' + JSON.stringify(resolve(root, 'src/main/' + name + '.ts'))).join('\n')
        }
    }]
})
const {output} = await bundle.generate({format: 'cjs', codeSplitting: false})
await bundle.close()
const load = new Function('require', 'module', 'exports', 'fetch', output[0].code)
const require = createRequire(import.meta.url)
const dependencies = new Map([
    ['node:crypto', require('node:crypto')],
    ['node:dns/promises', require('node:dns/promises')],
    ['node:events', require('node:events')],
    ['node:fs/promises', require('node:fs/promises')],
    ['node:https', require('node:https')],
    ['node:net', require('node:net')],
    ['node:os', require('node:os')],
    ['node:path', require('node:path')],
    ['node:stream', require('node:stream')],
    ['node:timers', require('node:timers')],
    ['node:timers/promises', require('node:timers/promises')],
    ['node:zlib', require('node:zlib')],
    ['cheerio', require('cheerio')],
    ['semver', require('semver')],
    ['tough-cookie', require('tough-cookie')]
])
const portal = 'https://webvpn.fudan.edu.cn'
const timetable = 'https://fdjwgl.fudan.edu.cn/student/for-std/course-table'
const listing = '<select id="allSemesters"><option selected value="23">模拟学期</option></select>' +
    '<script>const semesters = JSON.parse(\'[{"id":23,"name":"模拟学期","startDate":"2026-09-14"}]\')</script>'
const details = JSON.stringify({studentTableVms: [{id: 19, activities: [{
    lessonId: 22, weekIndexes: [1, 2], weekday: 2, startUnit: 3, endUnit: 4, room: '教室 A',
    courseName: '模拟课', teachers: ['模拟教师']
}]}]})
const library = JSON.stringify({code: 1, data: [{campusId: 1, campusName: '模拟馆', inNum: 28}]})
const notice = 'https://jwc.fudan.edu.cn/00/01/c1a1/page.htm'

async function fixture() {
    const requests = [], responses = [], direct = [], market = []
    const session = {
        fromPartition(name) {
            const isolated = Object.assign(new EventEmitter(), {
                name,
                setPermissionCheckHandler() {},
                setPermissionRequestHandler() {},
                setProxy: async settings => assert.deepEqual(settings, {mode: 'direct'}),
                webRequest: {onBeforeRequest: callback => { isolated.intercept = callback }},
                closeAllConnections: async () => {},
                clearAuthCache: async () => {},
                clearData: async () => {},
                clearStorageData: async () => {},
                clearCache: async () => {}
            })
            return isolated
        }
    }
    const authPages = []
    const electron = {
        BrowserWindow: class extends EventEmitter {
            constructor(options) {
                super()
                this.options = options
                this.webContents = Object.assign(new EventEmitter(), {
                    id: 7, isLoading: () => false, setWindowOpenHandler() {}, getURL: () => this.url
                })
            }
            setMenu() {}
            isDestroyed() {return !!this.closed}
            destroy() {this.closed = true; this.emit('closed')}
            async loadURL(url) {
                authPages.push({url, session:this.options.webPreferences.session})
                this.url = url
                queueMicrotask(() => this.webContents.emit('did-stop-loading'))
            }
        },
        session,
        safeStorage: {encryptStringAsync: async () => Buffer.from('fixture'), isAsyncEncryptionAvailable: async () => true,
            getSelectedStorageBackend: () => 'fixture'},
        net: {
            async fetch(url, init) {
                market.push({url, init})
                return Response.json({schema: 1, plugins: [{
                    name: 'Fixture', id: 'org.fixture.demo', description: 'test', repo: 'https://github.com/example/demo'
                }]})
            },
            request(options) {
                const request = new EventEmitter()
                request.abort = () => request.emit('abort')
                request.end = body => {
                    requests.push({...options, body})
                    const reply = responses.shift()
                    if (!reply) return request.emit('error', new Error('unexpected network call'))
                    queueMicrotask(() => {
                        if (reply.error) return request.emit('error', reply.error)
                        if (reply.redirect) return request.emit('redirect', 302, 'GET', reply.redirect)
                        const res = Object.assign(new EventEmitter(), {statusCode: reply.status ?? 200, headers: reply.headers ?? {}})
                        request.emit('response', res)
                        res.emit('data', Buffer.from(reply.text ?? reply))
                        res.emit('end')
                    })
                }
                return request
            }
        }
    }
    const module = {exports: {}}
    load(name => {
        if (name === 'electron') return electron
        if (name === 'node:http') return {
            get(options, receive) {
                direct.push(options)
                const item = responses.shift()
                assert.ok(item)
                const stream = Object.assign(Readable.from([Buffer.from(item.text)]), {statusCode: item.status, headers:{}})
                queueMicrotask(() => receive(stream))
                return new EventEmitter()
            }
        }
        assert.ok(dependencies.has(name), '测试未声明的依赖：' + name)
        return dependencies.get(name)
    }, module, module.exports, async (url, init) => {
        direct.push({url: String(url), init})
        return new Response(String(url).includes('mlibrary.') ? library : 'direct')
    })
    const api = module.exports
    const db = {
        getMessagePreferences: () => ({identity: 'student', educationLevel: db.level}),
        level: 'undergraduate',
        getTimetable: () => null, saveAccount() {},
        saveTimetable: (_name, value) => { db.saved = value }
    }
    const accounts = new api.AccountService(db)
    accounts.state = {status: 'signed-in', username: 'fixture', lastLogin: 'test-session'}
    accounts.jar = new CookieJar()
    const vpn = accounts.vpn
    await vpn.setMode('force')
    vpn.current = new api.VpnSession()
    responses.push('<html>常用站点</html>')
    assert.equal((await vpn.check()).connected, true)
    assert.equal(requests.shift().url, portal + '/')
    const handlers = {}
    const register = (name, listener) => { handlers[name] = listener }
    api.registerTimetableHandlers(db, accounts, register)
    api.registerLibraryHandlers(register, vpn)
    return {api, db, accounts, vpn, handlers, requests, responses, direct, market, authPages}
}

for (const mode of ['off','auto','force']) {
    test('校车独立首次认证并按原表单重试一次，异常与空班次不盲目重放 ' + mode, async () => {
        const {api,accounts,vpn,requests,responses,authPages} = await fixture()
        await vpn.setMode(mode)
        const parent = Object.assign(new EventEmitter(), {isDestroyed: () => false})
        const reader = new api.CampusReader(accounts)
        const url = 'https://zlapp.fudan.edu.cn/fudanbus/wap/default/lists'
        const target = mode === 'force' ? api.vpnTarget(url).href : url
        const sessionUrl = new URL('/uc/wap/login',url).href + '?redirect=' + encodeURIComponent(url)
        const load = (body='holiday=0') => reader.query({url,campus:true,auth:'fudan-uis',method:'POST',body},parent,AbortSignal.timeout(4000))
        const schedule = '{"e":0,"d":{"data":[{"lists":[{"start":"邯郸","end":"江湾"}]}]}}'
        const expired = '{"e":10013,"m":"用户信息已失效,请重新进入页面","d":null}'
        for (const [challenge,form] of [[{redirect:sessionUrl},'holiday=1'],[expired,'holiday=0'],
            [expired.replace('10013','"10013"'),'holiday=1']]) {
            const n = requests.length, a = authPages.length
            responses.push(challenge,schedule)
            assert.equal((await load(form)).body,schedule)
            assert.equal(authPages.length,a+1)
            assert.equal(authPages.at(-1).url,target)
            assert.equal(requests.length,n+2)
            for (const r of requests.slice(n)) {
                assert.equal(r.url,target)
                assert.equal(r.method,'POST')
                assert.equal(r.body,form)
                assert.equal(r.session,authPages.at(-1).session)
                assert(!Object.keys(r.headers).some(k=>k.toLowerCase()==='x-requested-with'))
            }
        }
        const count = authPages.length
        for (const data of ['{"e":0,"d":{"data":[]}}','{"e":123,"m":"不可用"}','{"e":10013,"d":{"data":[]}}','{']) {
            responses.push(data)
            assert.equal((await load()).body,data)
            assert.equal(authPages.length,count)
        }
        responses.push(expired,expired)
        const n = requests.length
        await assert.rejects(load(),/验证|认证/)
        assert.equal(authPages.length,count+1)
        assert.equal(requests.length,n+2)
        assert.equal(responses.length,0)
        responses.push({redirect:'https://unknown.example/login'})
        await assert.rejects(load(),/拦截/)
        assert.equal(authPages.length,count+1)
        assert(requests.every(r=>r.url===target))
        await assert.rejects(reader.query({url,auth:'fudan-uis',campus:true},parent,AbortSignal.timeout(2000)),/授权/)
        reader.dispose()
        await vpn.dispose()
    })
}

test('未声明的学校站点不接受校园只读查询，也不进入网关', async () => {
    const {api,accounts,vpn,requests,authPages} = await fixture()
    const parent = Object.assign(new EventEmitter(), {isDestroyed: () => false})
    const reader = new api.CampusReader(accounts)
    const url = 'https://other.fudan.edu.cn/records'
    assert.equal(vpn.accepts(url), false)
    for (const mode of ['force','off']) {
        await vpn.setMode(mode)
        await assert.rejects(reader.query({url,campus:true,auth:'fudan-uis'},parent,AbortSignal.timeout(3000)), /授权/)
    }
    assert.equal(requests.length,0)
    assert.equal(authPages.length,0)
    reader.dispose()
    await vpn.dispose()
})

test('原生旦挞登录、读帖、刷新、图片与课评默认只使用本应用网关', async () => {
    const {api, db, accounts, vpn, handlers, requests, responses, direct} = await fixture()
    db.saveCampusTokens = () => {}
    const {campus} = api.registerResearchHandlers(db, accounts, (name, listener) => { handlers[name] = listener })
    const example = {email: 'fixture@example.invalid', password: 'sample-only'}
    responses.push(JSON.stringify({access:'a',refresh:'b'}))
    const login = await handlers['research:campus-login']({},example)
    assert.ok(login.ok,login.error)
    assert.equal(example.password, '')
    assert.equal(requests[0].url, api.communityTarget('https://auth.fduhole.com/api/login','POST'))
    responses.push({status:401,text:'{}'},JSON.stringify({access:'c',refresh:'d'}),'[]')
    const page = await campus.get('fixture','/holes',{size:10},1000)
    assert.deepEqual(await page.json(), [])
    assert.equal(requests[1].headers.authorization,'Bearer a')
    assert.equal(requests[2].url, api.communityTarget('https://auth.fduhole.com/api/refresh','POST'))
    assert.equal(requests[2].headers.authorization,'Bearer b')
    assert.equal(requests[3].headers.authorization,'Bearer c')
    responses.push({headers:{'content-type':'image/webp'},text:'image'},'[]')
    const image = await campus.getForum('fixture',new URL('https://image.fduhole.com/sample.webp'),1000)
    assert.equal(image.headers.get('content-type'),'image/webp')
    assert.equal(await image.text(),'image')
    await campus.get('fixture','/v3/course_groups/search',{keyword:'示例'},1000)
    assert(requests.at(-1).url.includes('/api/v3/course_groups/search?'))
    assert.equal(direct.length,0)
    vpn.setCommunity(false)
    await campus.get('fixture','/holes',{},1000)
    assert.equal(direct[0].url, 'https://forum.fduhole.com/api/holes')
    await vpn.dispose()
})

test('直连教室只从固定站点读取选定教学楼和日期，不携带身份也不跟随跳转', async () => {
    const {api,accounts,vpn,responses,direct} = await fixture()
    await vpn.logout()
    const reader = new api.CampusReader(accounts)
    const query = path => reader.query({campus:true,auth:'fudan-uis',url:'https://classroom.campus.invalid'+path},
        {},AbortSignal.timeout(2000))
    responses.push({status:200,text:'fixture'},{status:302,text:'redirect'})
    assert.equal((await query('/daystatus.asp?day=2026-12-27&b=HGX')).body,'fixture')
    await assert.rejects(query('/?c=&p=&day=2026-12-27&b=H2'),/有效页面/)
    await assert.rejects(query('/?c=&p=&day=2026-12-27&b=H2&other=x'),/授权/)
    assert.deepEqual(direct.map(r=>r.path),['/daystatus.asp?b=HGX&day=2026-12-27','/?b=H2&c=&p=&day=2026-12-27'])
    assert.ok(direct.every(r=>r.hostname==='10.64.130.6' && r.port===80 && !r.headers && !r.auth))
    reader.dispose()
    await vpn.dispose()
})

test('校园直连的 GET、表单、校园卡会话、账号范围和站外重定向', async () => {
    const {api, accounts, vpn, requests, responses, direct} = await fixture()
    await vpn.logout()
    const reader = new api.CampusReader(accounts)
    const query = (url,body) => reader.query({campus:true, auth:'fudan-uis', url,
        method: body ? 'POST' : 'GET', body}, {}, AbortSignal.timeout(2000))
    const index = 'https://ecard.fudan.edu.cn/epay/consume/index'
    const bus = 'https://zlapp.fudan.edu.cn/fudanbus/wap/default/lists'
    const body = 'starttime=2026-12-01&endtime=2026-12-13&tabNo=1&pageNo=1&pager.offset=10&tradename=&timetype=1&_tradedirect=on&_csrf=session&aaxmlrequest=true'
    responses.push(details, '{"data":[]}', '<meta name="_csrf" content="example-only">','<data></data>')
    await query(timetable+'/semester/23/print-data')
    assert.equal((await query(bus,'holiday=0')).body, '{"data":[]}')
    assert.equal((await query(index.replace('/index','/query'),body)).body,'<data></data>')
    assert.equal(requests[0].method,'GET')
    assert.equal(requests[1].body,'holiday=0')
    assert.equal(requests[2].url,index)
    assert.equal(requests[2].session,requests[3].session)
    assert.notEqual(requests[0].session,requests[1].session)
    assert.match(requests[3].body,/_csrf=example-only/)
    assert(requests.every(req => req.session.name.startsWith('campus-') && req.redirect==='manual'))
    responses.push({redirect:'https://invalid.example/'})
    await assert.rejects(query(bus,'holiday=1'),/拦截/)
    await assert.rejects(query(bus,'holiday=1&extra=1'),/授权/)
    await assert.rejects(query('https://fdjwgl.fudan.edu.cn/student/for-std/grade/sheet/info/33?semester=23'),/授权/)
    assert.equal(direct.length,0)
    reader.dispose()
    await vpn.dispose()
})

test('native timetable, exam, eLearning, library, card and notice reads use the verified route', async () => {
    const {api, db, accounts, vpn, handlers, requests, responses, direct} = await fixture()
    responses.push(listing, details)
    const undergraduate = await handlers['timetable:get']({}, {refresh: true})
    assert.ok(undergraduate.ok, undergraduate.error)
    assert.equal(db.saved.courses[0].name, '模拟课')
    assert.equal(requests[0].url, api.vpnTarget(timetable).href)
    assert.equal(requests[1].url, api.vpnTarget(timetable + '/semester/23/print-data').href)
    db.level = 'master'
    responses.push(JSON.stringify({results: [{KCMC: '研究生模拟课', ZCBH: '1100', KSJCDM: 2, XQ: 3}]}))
    const graduate = await handlers['timetable:get']({}, {refresh: true})
    assert.ok(graduate.ok, graduate.error)
    assert.equal(db.saved.courses[0].name, '研究生模拟课')
    assert.match(requests.at(-1).url, /loadKbxx\.do\?_=[0-9]+$/)
    responses.push(listing, details,
        '<table><tr><th>考试科目</th><th>时间</th></tr><tr><td>模拟课</td><td>2027-01-05 09:00-11:00</td></tr></table>')
    const exams = api.parseExamPage(await accounts.readExamPage())
    assert.equal(exams.exams[0].course, '模拟课')
    assert.ok(requests.at(-1).url.endsWith('/exam-arrange/info/19'))
    responses.push(library)
    const crowding = await handlers['library:crowding']({}, true)
    assert.equal(crowding.data.items[0].count, 28)
    assert.equal(requests.at(-1).method, 'POST')
    assert.ok(requests.at(-1).url.endsWith('/api/common/h5/getspaceseat'))
    responses.push('<article><p>教务处测试通知</p></article>', '<article>研究生院测试通知</article>')
    assert.equal(api.parseNoticeDetail(await accounts.readNotice(notice), notice, 'jwc').content, '教务处测试通知')
    const news = 'https://gs.fudan.edu.cn/00/02/page.htm'
    assert.equal(api.parseNoticeDetail(await accounts.readPage(news), news, 'gs').content, '研究生院测试通知')
    responses.push('<div class="custname">模拟姓名</div><div class="payway-box-bottom-item"><p>32.10</p></div>')
    assert.equal(await accounts.readCampusCardBalance(false), '32.10')
    const next = api.vpnTarget('https://elearning.fudan.edu.cn/api/v1/courses?page=2').href
    responses.push({text: '[{"id":1}]', headers: {link: '<' + next + '>; rel="next"'}}, '[{"id":2}]')
    const courses = await accounts.withServiceSession(read => api.readPages(read, '/api/v1/courses'))
    assert.deepEqual(courses, [{id: 1}, {id: 2}])
    assert.equal(requests.at(-1).url, next)
    assert.ok(requests.every(req => req.url.startsWith(portal + '/https/') && req.session.name.startsWith('fdunav-vpn-')))
    assert.equal(direct.length, 0)
    assert.equal(responses.length, 0)
    await vpn.dispose()
})

test('market and outside-scope reads remain independent and logout restores normal school access', async () => {
    const {api, accounts, vpn, handlers, requests, direct, market} = await fixture()
    const registry = new api.PluginRegistry({})
    assert.equal((await registry.list(true)).entries.length, 1)
    assert.equal(market[0].url, api.defaultRegistryUrl)
    assert.equal(market[0].init.credentials, 'omit')
    assert.equal(vpn.accepts(api.defaultRegistryUrl), false)
    assert.equal(await accounts.readPage('https://fao.fudan.edu.cn/'), 'direct')
    assert.equal(requests.length, 0)
    await vpn.logout()
    assert.equal(await accounts.readNotice(notice), 'direct')
    assert.equal((await handlers['library:crowding']({}, true)).data.items[0].count, 28)
    assert.deepEqual(direct.map(r => r.url), [
        'https://fao.fudan.edu.cn/', notice, 'https://mlibrary.fudan.edu.cn/api/common/h5/getspaceseat'
    ])
    assert.equal(requests.length, 0)
    await vpn.dispose()
})

test('plugin requests require approved campus forms, bind card token retrieval to one channel and revoke grade scope', async () => {
    const {api, accounts, vpn, requests, responses, direct} = await fixture()
    const reader = new api.CampusReader(accounts)
    const query = (url, body) => reader.query({
        auth: 'fudan-uis', campus: true, url, method: body ? 'POST' : 'GET', body
    }, {isDestroyed: () => false}, new AbortController().signal)
    await assert.rejects(query('https://my.fudan.edu.cn/private'))
    const form = new URLSearchParams({
        aaxmlrequest: 'true', pageNo: '1', tabNo: '1', 'pager.offset': '10', tradename: '', starttime: '2026-12-01',
        endtime: '2026-12-20', timetype: '1', _tradedirect: 'on', _csrf: 'session'
    }).toString()
    const queryUrl = 'https://ecard.fudan.edu.cn/epay/consume/query'
    await assert.rejects(query(queryUrl, form + '&extra=1'))
    assert.equal(requests.length, 0)
    responses.push('<meta name="_csrf" content="fixture-only">', '<xml/>')
    assert.equal((await query(queryUrl, form)).body, '<xml/>')
    assert.equal(new URLSearchParams(requests[1].body).get('_csrf'), 'fixture-only')
    assert.equal(requests[0].session, requests[1].session)
    assert.equal(requests[1].headers.referer, requests[0].url)
    responses.push(details, '<select id="semester"><option value="23">春季</option></select><input name="hidden" value="not-in-payload">')
    const parsed = await query(timetable + '/semester/23/print-data')
    assert.deepEqual(JSON.parse(parsed.body), {studentTableVms: [{id: 19}]})
    const grades = 'https://fdjwgl.fudan.edu.cn/student/for-std/grade/sheet/semester-index/19'
    const table = (await query(grades)).body
    assert.match(table,/春季/)
    assert.doesNotMatch(table,/not-in-payload/)
    await vpn.setMode('auto')
    await assert.rejects(query(grades))
    responses.push('room fixture')
    const room = await query('https://classroom.campus.invalid/daystatus.asp?b=H2&day=2026-12-25')
    assert.equal(room.body, 'room fixture')
    assert.ok(requests.at(-1).url.startsWith(portal + '/http/'))
    assert.equal(direct.length, 0)
    reader.dispose()
    await vpn.dispose()
})
