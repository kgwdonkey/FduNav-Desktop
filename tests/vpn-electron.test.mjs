import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

async function run(app) {
    app.setPath('userData', process.env.FDUNAV_USER_DATA_DIR)
    await app.whenReady()
    const {VpnSession} = await import('../src/main/campus-vpn-session.ts')
    const seen = []
    const server = createServer(async (req, res) => {
        let body = ''
        for await (const chunk of req) body += chunk
        seen.push({url: req.url, cookie: req.headers.cookie, auth: req.headers.authorization, body})
        if (req.url === '/redirect') res.writeHead(302, {location: '/forbidden'})
        else res.writeHead(200, {'content-type': 'text/plain; charset=utf-8', 'set-cookie': 'fixture=one; HttpOnly; Path=/'})
        res.end('fixture')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = 'http://127.0.0.1:' + server.address().port
    const first = new VpnSession()
    const second = new VpnSession()
    try {
        assert.equal(first.browser.getStoragePath(), null)
        const result = await first.read(base + '/read', {headers: {Cookie: 'external', Authorization: 'external'}})
        assert.equal(await result.response.text(), 'fixture')
        assert.equal(result.response.headers.get('set-cookie'), null)
        assert.equal(result.response.headers.get('content-type'), 'text/plain; charset=utf-8')
        assert.equal(await first.browser.resolveProxy('https://webvpn.fudan.edu.cn'), 'DIRECT')
        await first.read(base + '/post', {method: 'POST', body: 'page=1'})
        await second.read(base + '/other', {})
        assert.deepEqual(seen.map(r => r.cookie), [undefined, 'fixture=one', undefined])
        assert.ok(seen.every(r => r.auth === undefined))
        assert.equal(seen[1].body, 'page=1')
        const reply = await first.read(base + '/redirect', {})
        assert.equal(reply.redirect, base + '/forbidden')
        assert.equal(seen.length, 4)
    } finally {
        await Promise.all([first.close(), second.close()])
        server.closeAllConnections()
        server.close()
    }
    assert.equal((await first.browser.cookies.get({})).length, 0)
    process.stdout.write('VPN_ELECTRON_OK\n')
}

if (process.versions.electron) {
    const {app} = await import('electron')
    run(app).then(() => app.exit(0), error => {
        process.stderr.write(String(error.stack) + '\n')
        app.exit(1)
    })
} else {
    const {test} = await import('node:test')
    const {default: electron} = await import('electron')
    test('Electron loopback isolates cookies, blocks redirect traversal and clears the memory partition', () => {
        const dir = mkdtempSync(join(tmpdir(), 'fdunav-vpn-test-'))
        const output = execFileSync(electron, [fileURLToPath(import.meta.url)], {
            windowsHide: true, timeout: 25000, encoding: 'utf8',
            env: {...process.env, FDUNAV_USER_DATA_DIR: dir}
        })
        assert.match(output, /VPN_ELECTRON_OK/)
    })
}
