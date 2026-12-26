import {createHash} from 'node:crypto'
import type {AppDatabase} from './database'
import type {SecretStorage} from './llm-settings'
import type {MailAccounts} from './mail-accounts'
import {type MailDraft, type MailDraftSummary, type MailSendResult, validateMailDraft} from '../shared/mail'
import {MailError} from './mail-errors'

export interface MailSendReceipt {
    fingerprint: string;
    state: 'pending' | 'sent' | 'unknown' | 'failed';
    result?: MailSendResult
}

export class MailDrafts {
    private busy = new Set<string>()

    constructor(private db: AppDatabase, private secrets: SecretStorage, private accounts: MailAccounts) {
    }

    async get(id: string): Promise<MailDraft> {
        this.validId(id)
        const owner = this.accounts.owner(), revision = this.accounts.revision(owner)
        await this.accounts.available()
        const encrypted = this.db.getMailDraft(owner, id)
        if (!encrypted) throw new MailError('not_found', '草稿已不存在。')
        try {
            const raw = JSON.parse(await this.secrets.decrypt(encrypted)), checked = validateMailDraft(raw)
            this.accounts.assert(owner, revision)
            if (!checked.ok || raw.id !== id || typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt))) throw new Error()
            return {...checked.data, updatedAt: raw.updatedAt}
        } catch (error) {
            if (error instanceof MailError) throw error
            throw new MailError('forbidden', '无法解密这封草稿，原内容未被修改。')
        }
    }

    async list(): Promise<MailDraftSummary[]> {
        const owner = this.accounts.owner(), summaries: MailDraftSummary[] = []
        for (const id of this.db.listMailDraftIds(owner)) {
            const draft = await this.get(id);
            summaries.push(this.summary(draft))
        }
        this.accounts.owner(owner);
        return summaries
    }

    private idleKey(owner: string, id: string) {
        this.validId(id)
        const key = owner + ':' + id
        if (this.busy.has(key)) throw new MailError('transient', '正在处理这封草稿，请稍候。')
        return key
    }

    lock(owner: string, id: string) {
        const key = this.idleKey(owner, id)
        this.busy.add(key)
        return () => this.busy.delete(key)
    }

    private releasingDraft(existing: MailDraft | null, draft: MailDraft) {
        return existing?.sendState === 'unknown' && !draft.sendState &&
            this.fingerprint(existing) === this.fingerprint(draft)
    }

    async save(raw: unknown, lockedOwner?: string): Promise<MailDraftSummary> {
        const checked = validateMailDraft(raw)
        if (!checked.ok) throw new MailError('invalid_args', checked.error)
        const draft = checked.data, owner = this.accounts.owner(lockedOwner), revision = this.accounts.revision(owner)
        const unlock = lockedOwner ? undefined : this.lock(owner, draft.id)
        try {
            await this.accounts.available()
            const existing = this.db.getMailDraft(owner, draft.id) ? await this.get(draft.id) : null
            if (!lockedOwner && existing?.sendState && (draft.sendRequestId !== existing.sendRequestId || draft.sendState !== existing.sendState || this.fingerprint(existing) !== this.fingerprint(draft))) throw new MailError('forbidden', '这封草稿的发送结果尚未确认，请先核对已发送邮件。')
            if (!lockedOwner || !this.releasingDraft(existing, draft)) {
                const accounts = await this.accounts.list()
                if (!accounts.some(account => account.id === draft.accountId)) throw new MailError('forbidden', '发件邮箱已移除，请选择另一个邮箱后保存。')
            }
            const encrypted = await this.secrets.encrypt(JSON.stringify(draft))
            this.accounts.assert(owner, revision)
            if (!this.db.getMailDraft(owner, draft.id) && this.db.listMailDraftIds(owner).length >= 200) throw new MailError('invalid_args', '本地草稿已达 200 封，请先清理不需要的草稿。')
            this.db.saveMailDraft(owner, draft.id, encrypted, draft.updatedAt)
            return this.summary(draft)
        } finally {
            unlock?.()
        }
    }

    remove(id: string, lockedOwner?: string): null {
        const owner = this.accounts.owner(lockedOwner)
        if (lockedOwner) this.validId(id)
        else this.idleKey(owner, id)
        this.db.deleteMailDraft(owner, id)
        return null
    }

    fingerprint(draft: MailDraft) {
        const {id: _id, updatedAt: _updatedAt, sendRequestId: _request, sendState: _state, ...content} = draft
        return createHash('sha256').update(JSON.stringify(content)).digest('hex')
    }

    async receipt(owner: string, id: string): Promise<MailSendReceipt | null> {
        this.validId(id);
        this.accounts.owner(owner);
        await this.accounts.available()
        const raw = this.db.getMailSend(owner, id)
        if (!raw) return null
        try {
            const receipt = JSON.parse(await this.secrets.decrypt(raw)) as MailSendReceipt | null
            this.accounts.owner(owner)
            if (!receipt || !/^[a-f0-9]{64}$/.test(receipt.fingerprint) || !['pending', 'sent', 'unknown', 'failed'].includes(receipt.state) ||
                (receipt.result && (!['sent', 'unknown'].includes(receipt.result.status) || typeof receipt.result.message !== 'string' || receipt.result.message.length > 4096 || (receipt.result.messageId !== null && typeof receipt.result.messageId !== 'string'))) ||
                (receipt.state === 'sent' && receipt.result?.status !== 'sent')) throw new Error()
            return receipt
        } catch {
            throw new MailError('forbidden', '无法读取发送状态，请先检查“已发送”，避免重复发送。')
        }
    }

    async saveReceipt(owner: string, id: string, receipt: MailSendReceipt) {
        this.validId(id);
        await this.accounts.available()
        const encrypted = await this.secrets.encrypt(JSON.stringify(receipt))
        this.db.saveMailSend(owner, id, encrypted)
    }

    private validId(id: unknown): asserts id is string {
        if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{16,64}$/.test(id)) throw new MailError('invalid_args', '草稿引用无效。')
    }

    private summary(draft: MailDraft): MailDraftSummary {
        return {
            id: draft.id,
            accountId: draft.accountId,
            to: draft.to,
            subject: draft.subject,
            preview: draft.body.slice(0, 160),
            updatedAt: draft.updatedAt, ...(draft.sendState ? {sendState: draft.sendState} : {})
        }
    }
}
