import {load} from 'cheerio'
import {busLists} from './campus-bus.ts'
import type {ExternalRequest} from '../shared/plugin-access'

export interface CampusScope {
    student?: string
    grade?: string
    department?: string
}

const simple = new Set([
    'https://fdjwgl.fudan.edu.cn/student/for-std/course-table',
    'https://yzsfwapp.fudan.edu.cn/gsapp/sys/wdcjapp/*default/index.do',
    'https://yzsfwapp.fudan.edu.cn/gsapp/sys/wdcjapp/modules/xscjcx/jdjscjcx.do',
    'https://zlapp.fudan.edu.cn/fudanelec/wap/default/info',
    'https://my.fudan.edu.cn/simple_list/stqk',
    'https://ecard.fudan.edu.cn/epay',
    'https://ecard.fudan.edu.cn/epay/consume/index'
])

function matches(params: URLSearchParams, shape: Record<string, RegExp | string>) {
    return params.size === Object.keys(shape).length && Object.entries(shape).every(([key, pattern]) => {
        const value = params.get(key)
        return value !== null && (typeof pattern === 'string' ? value === pattern : pattern.test(value))
    })
}

function day(value: string | null) {
    if (!value || !/^\d{4}-\d\d-\d\d$/.test(value)) return NaN
    const time = Date.parse(value)
    return Number.isFinite(time) && new Date(time).toISOString().startsWith(value) ? time : NaN
}

function schoolQuery(url: URL, scope: CampusScope) {
    if (simple.has(url.href)) return true
    const {pathname: path, searchParams: p} = url
    if (url.origin === 'https://classroom.campus.invalid') {
        if (path !== '/' && path !== '/daystatus.asp' || !Number.isFinite(day(p.get('day')))) return false
        const fields: Record<string, RegExp | string> = {b: /^(HGD|HGX|H[2-6]|F[12]|J[AB]|Z2)$/, day: /^\d{4}-\d\d-\d\d$/}
        if (path === '/') Object.assign(fields, {c: '', p: ''})
        return matches(p, fields)
    }
    if (url.origin !== 'https://fdjwgl.fudan.edu.cn' || !path.startsWith('/student/for-std/')) return false
    const page = path.slice('/student/for-std/'.length)
    if (/^course-table\/semester\/\d{1,12}\/print-data$/.test(page)) return !url.search
    if (!scope.student) return false
    if (page === 'grade/sheet/semester-index/' + scope.student || page === 'grade/my-gpa/search-index/' + scope.student) return !url.search
    if (page === 'grade/sheet/info/' + scope.student) return matches(p, {semester: /^\d{1,12}$/})
    return page === 'grade/my-gpa/search' && !!scope.grade && !!scope.department && matches(p, {
        studentAssoc: scope.student, grade: scope.grade, departmentAssoc: scope.department, majorAssoc: ''
    })
}

function schoolForm(url: string, p: URLSearchParams) {
    switch (url) {
        case busLists:
            return matches(p, {holiday: /^[01]$/})
        case 'https://my.fudan.edu.cn/data_tables/ykt_xszsqyydqk.json':
            return matches(p, {draw: '2', start: /^\d{1,5}$/, length: '30'}) && Number(p.get('start')) % 30 === 0
        case 'https://my.fudan.edu.cn/data_tables/bks_xx_cj.json':
            return matches(p, {start: /^\d{1,5}$/, length: '100'}) && Number(p.get('start')) % 100 === 0
        case 'https://ecard.fudan.edu.cn/epay/consume/query': {
            const days = (day(p.get('endtime')) - day(p.get('starttime'))) / 86400000
            return days >= 0 && days <= 31 && matches(p, {
                aaxmlrequest: 'true', pageNo: /^[1-9]\d{0,3}$/, tabNo: '1', 'pager.offset': '10', tradename: '',
                starttime: /^\d{4}-\d\d-\d\d$/, endtime: /^\d{4}-\d\d-\d\d$/, timetype: '1',
                _tradedirect: 'on', _csrf: 'session'
            })
        }
        default:
            return false
    }
}

export function campusTarget(req: ExternalRequest, scope: CampusScope) {
    const url = new URL(req.url)
    const method = req.method ?? 'GET'
    if (req.campus !== true || req.auth !== 'fudan-uis' || req.sessionId !== undefined || req.headers !== undefined ||
        req.responseHeaders !== undefined || (req.responseType ?? 'text') !== 'text' || url.username || url.password ||
        url.port || url.hash || url.protocol !== 'https:' || req.url.length > 2048) throw new Error('校园查询参数无效。')
    if (method === 'GET' && req.body === undefined && schoolQuery(url, scope)) {
        if (url.origin === 'https://classroom.campus.invalid') return 'http://10.64.130.6' + url.pathname + url.search
        return url.href
    }
    if (method === 'POST' && typeof req.body === 'string' && req.body.length < 1024 &&
        schoolForm(url.href, new URLSearchParams(req.body))) return url.href
    throw new Error('此地址或表单未获校园只读访问授权，请从当前账号重新查询。')
}

function rankingResult(text: string, scope: CampusScope, username: string) {
    const data: unknown = JSON.parse(text)?.data
    if (!Array.isArray(data)) throw new Error('无法识别绩点数据。')
    const rows = data.filter(row => row && typeof row === 'object' && !Array.isArray(row))
    const normalized = username.trim().toLowerCase()
    const matches = rows.filter(row => {
        const code = String(row.code ?? '').trim().toLowerCase()
        if (code) return !!normalized && code === normalized
        return scope.student && String(row.studentAssoc?.id ?? row.studentAssoc ?? row.student?.id ?? '') === scope.student
    })
    const count = rows.length
    if (matches.length !== 1) return JSON.stringify({data: [], count, majorCount: 0})
    const self = matches[0]
    const major = typeof self.major === 'string' ? self.major.trim() : ''
    const group = major ? rows.filter(row => typeof row.major === 'string' && row.major.trim() === major) : []
    const rank = Number(self.ranking)
    const ordinalIn = (people: typeof rows) => {
        if (!people.length || !Number.isSafeInteger(rank) || rank < 1) return null
        return 1 + people.filter(row => {
            const value = Number(row.ranking)
            return Number.isSafeInteger(value) && value > 0 && value < rank
        }).length
    }
    const majorRank = ordinalIn(group)
    return JSON.stringify({count, majorCount: group.length, data: [{
        code: username, ...scalars(self, ['grade', 'department', 'gpa', 'credit', 'ranking']),
        major, ordinal: ordinalIn(rows), majorRank, majorOrdinal: majorRank
    }]})
}

function scalars(row: Record<string, unknown> | null, keys: string[]) {
    return Object.fromEntries(Object.entries(row ?? {}).filter(([key, value]) =>
        keys.includes(key) && (value === null || typeof value === 'string' || typeof value === 'number')))
}

const formDocument = load('')

function formElement(tag: 'meta' | 'input' | 'select' | 'option', attributes: Record<string, string>) {
    const field = formDocument('body').clone()
    const node = field.get(0)
    if (!node) throw new Error('生成校园表单失败。')
    node.tagName = tag
    return field.attr(attributes)
}

function termSelectorHtml(text: string, id: 'semester' | 'allSemesters') {
    const $ = load(text)
    const select = id === 'semester' ? $('#semester').first() : $('#allSemesters').first()
    if (!select.length) throw new Error('未找到教务学期列表。')
    const filtered = formElement('select', {id})
    select.find('option').each((_, element) => {
        const item = $(element)
        const value = item.attr('value') ?? ''
        if (!/^\d{1,12}$/.test(value)) return
        const option = formElement('option', {value}).text(item.text())
        if (item.attr('selected') !== undefined) option.attr('selected', 'selected')
        filtered.append(option)
    })
    return formDocument.html(filtered)
}

function semesterGrades(url: URL, text: string) {
    const semester = url.searchParams.get('semester')
    if (!semester || !/^\d{1,12}$/.test(semester)) throw new Error('未取得学期编号。')
    const map: unknown = JSON.parse(text)?.semesterId2studentGrades
    if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('未取得学期成绩。')
    const rows: unknown = Object.entries(map).find(([key]) => key === semester)?.[1] ?? []
    if (!Array.isArray(rows)) throw new Error('成绩数据格式错误。')
    const grades = rows.map(row => scalars(row, [
        'lessonCode', 'courseCode', 'courseName', 'courseNameEn', 'courseModuleTypeName', 'courseType',
        'gaGrade', 'gp', 'credit', 'credits'
    ]))
    return JSON.stringify({semesterId2studentGrades: Object.fromEntries([[semester, grades]])})
}

function rankingFormHtml(text: string, scope: CampusScope) {
    const $ = load(text)
    const grade = $('input[name=grade]').val()?.toString() ?? ''
    const department = $('input[name=departmentAssoc]').val()?.toString() ?? ''
    if (!/^\d{1,8}$/.test(grade) || !/^\d{1,16}$/.test(department)) {
        scope.grade = scope.department = undefined
        throw new Error('无法确认当前专业和年级。')
    }
    scope.grade = grade
    scope.department = department
    const year = formElement('input', {name: 'grade', value: grade})
    const dept = formElement('input', {name: 'departmentAssoc', value: department})
    return formDocument.html(year) + formDocument.html(dept)
}

export function campusResult(url: string, text: string, scope: CampusScope, username: string) {
    const target = new URL(url)
    const path = target.pathname
    if (url === 'https://ecard.fudan.edu.cn/epay' || url.endsWith('/*default/index.do')) return ''
    if (path === '/epay/consume/index') return formDocument.html(formElement('meta', {name: '_csrf', content: 'session'}))
    if (path.endsWith('/course-table')) return termSelectorHtml(text, 'allSemesters')
    if (path.includes('/grade/sheet/semester-index/')) return termSelectorHtml(text, 'semester')
    if (path.endsWith('/fudanelec/wap/default/info')) {
        const reply = JSON.parse(text)
        return JSON.stringify({...scalars(reply, ['e']), d: scalars(reply?.d, [
            'fj_used', 'fj_surplus', 'fj_update_time', 'xq', 'ssmc', 'fjmc'
        ])})
    }
    if (path.includes('/grade/sheet/info/')) return semesterGrades(target, text)
    if (path.endsWith('/print-data')) {
        const student = JSON.parse(text)?.studentTableVms?.[0]?.id
        if (!/^\d{1,16}$/.test(String(student))) throw new Error('无法确认当前教务身份。')
        scope.student = String(student)
        scope.department = scope.grade = undefined
        return JSON.stringify({studentTableVms: [{id: student}]})
    }
    if (path.includes('/grade/my-gpa/search-index/')) return rankingFormHtml(text, scope)
    if (path.endsWith('/grade/my-gpa/search')) return rankingResult(text, scope, username)
    return text
}
