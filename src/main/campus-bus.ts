export const busLists = 'https://zlapp.fudan.edu.cn/fudanbus/wap/default/lists'

export function busSessionExpired(text: string) {
    if (text.length > 4096 || !text.trimStart().startsWith('{')) return false
    try {
        const data = JSON.parse(text.trim())
        return (data.e === 10013 || data.e === '10013') && !Array.isArray(data.d?.data)
    } catch {
        return false
    }
}

export function busLoginRedirect(redirect: string, base = 'https://zlapp.fudan.edu.cn/') {
    if (!URL.canParse(redirect)) return false
    const next = new URL(redirect)
    if (next.username || next.password || next.hash) return false
    const path = next.origin + next.pathname
    return [base, 'https://zlapp.fudan.edu.cn/'].some(root => path === root + 'uc/wap/login' ||
        path === root + 'a_fudanzlapp/api/sso/index')
}
