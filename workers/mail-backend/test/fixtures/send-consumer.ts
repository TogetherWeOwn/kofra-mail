import { DurableObject } from 'cloudflare:workers';
import { accountSendQuota, type QuotaPort, type SendFence, type SendQuotaBinding } from '../../src/mailbox-send-quota.ts';
import type { SendRequest } from '../../src/send-mime.ts';
import {
  dispatchSend, storeSendResult, type ConsumerMailbox, type ConsumerPorts, type DispatchOutcome, type ResultNotice,
} from '../../src/send-consumer.ts';
import { type SendDispatch } from '../../src/worker.ts';
import { mailboxName } from '../../src/mailbox-name.ts';

type Env = {
  MAILBOX: { getByName(name: string): ConsumerMailbox & { sendQueue(): Promise<unknown[]> } };
  SEND_QUOTA: SendQuotaBinding;
  DIRECTORY: D1Database;
};

export type EmailBehaviour =
  | { result: 'accept'; messageId?: string | null; value?: unknown }
  | { result: 'reject'; code?: string; typeError?: boolean }
  | { result: 'throw'; code?: string }
  | { result: 'hold'; then: EmailBehaviour };

export type EmailCall = {
  n: number; mb: string; sendId: string; fence: SendFence | null; deadline: number | null; granted: boolean; consumerNow: number; real: number; authClock: number;
  to: string[]; cc: string[]; bcc: string[]; subject: string; text: string; replyTo: string | null; headers: Record<string, string>;
  attachments: { filename: string; type: string; size: number }[];
};

class FixtureCrash extends Error { constructor() { super('Fixture consumer crashed'); } }
type Run = { dead: boolean; auth: { fence: SendFence; deadline: number; lead: number; forged: boolean } | null; checked?: boolean };
type Gate = { reached: PromiseWithResolvers<void>; resume: PromiseWithResolvers<void>; wait: boolean; crash: boolean; taken?: boolean };

const address = (value: unknown) => typeof value === 'string' ? value : (value as { email: string }).email;
const addresses = (value: unknown) => value === undefined ? [] : (Array.isArray(value) ? value : [value]).map(address);

export function sendConsumerFixture(mailboxNow: (env: never) => number) {
  return class SendConsumer extends DurableObject<Env> {
    private mailboxLead = 0;
    private consumerLead = 0;
    private readonly script: EmailBehaviour[] = [];
    private readonly calls: EmailCall[] = [];
    private readonly authorizations: SendFence[] = [];
    private readonly requests: SendRequest[] = [];
    private readonly notices: ResultNotice[] = [];
    private readonly gates = new Map<string, Gate>();
    private readonly failures = new Map<string, number>();
    private readonly consumed = new Map<string, number>();
    private messages = 0;

    private mailboxClock() { return mailboxNow(this.env as never); }
    private real() { return this.mailboxClock() - this.mailboxLead; }
    private consumerNow() { return this.real() + this.consumerLead; }

    setLeads(leads: { mailbox?: number; consumer?: number }) {
      if (leads.mailbox !== undefined) this.mailboxLead = leads.mailbox;
      if (leads.consumer !== undefined) this.consumerLead = leads.consumer;
    }
    leads() { return { mailbox: this.mailboxLead, consumer: this.consumerLead, real: this.real(), consumerNow: this.consumerNow() }; }
    scriptEmail(behaviours: EmailBehaviour[]) { this.script.push(...behaviours); }
    emailCalls() { return this.calls; }
    authorizationCalls() { return this.authorizations; }
    emailRequest(n: number) {
      const request = this.requests[n - 1];
      const attachments = (request.attachments ?? []).map(({ content, ...rest }) => ({ ...rest,
        content: typeof content === 'string' ? content : btoa(String.fromCharCode(...new Uint8Array(content instanceof ArrayBuffer ? content
          : (content as ArrayBufferView).buffer.slice((content as ArrayBufferView).byteOffset, (content as ArrayBufferView).byteOffset + (content as ArrayBufferView).byteLength)))) }));
      return { ...request, attachments };
    }
    resultNotices() { return this.notices; }
    failNext(method: string, times = 1) { this.failures.set(method, times); }
    private yieldTrap = false;
    trapYieldAfterCheck(armed: boolean) { this.yieldTrap = armed; }
    private forgedAuthorization = false;
    forgeNextAuthorization() { this.forgedAuthorization = true; }
    private recordAnswer?: 'stale' | 'gone';
    answerNextRecord(status: 'stale' | 'gone') { this.recordAnswer = status; }
    private suppressed?: number[];
    suppressNextResult(indexes: number[]) { this.suppressed = indexes; }
    private bindingMissing = false;
    removeBinding(missing: boolean) { this.bindingMissing = missing; }
    pauseAt(point: string) {
      this.gates.set(point, { reached: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>(), wait: true, crash: false });
    }
    crashAt(point: string) {
      this.gates.set(point, { reached: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>(), wait: false, crash: true });
    }
    async pausedAt(point: string) { await this.gates.get(point)!.reached.promise; }
    resumeAt(point: string, crash = false) {
      const gate = this.gates.get(point);
      this.gates.delete(point);
      if (!gate) return;
      gate.crash = crash;
      gate.resume.resolve();
    }
    dispatched() { return this.messages; }
    resetDrain(ws: string, mb: string) { this.consumed.delete(mailboxName(ws, mb)); }

    private async seam(run: Run, point: string) {
      if (run.dead) throw new FixtureCrash();
      const gate = this.gates.get(point);
      if (!gate || gate.taken) return;
      gate.taken = true;
      gate.reached.resolve();
      if (gate.wait) await gate.resume.promise;
      else this.gates.delete(point);
      if (gate.crash) run.dead = true;
      if (run.dead) throw new FixtureCrash();
    }
    private failure(method: string) {
      const left = this.failures.get(method) ?? 0;
      if (left <= 0) return;
      this.failures.set(method, left - 1);
      throw new Error(`Fixture ${method} failure`);
    }
    private async step<T>(run: Run, name: string, call: () => Promise<T>): Promise<T> {
      await this.seam(run, `before:${name}`);
      this.failure(name);
      const value = await call();
      this.failure(`after:${name}`);
      await this.seam(run, `after:${name}`);
      return value;
    }

    private ports(run: Run, message: SendDispatch): ConsumerPorts {
      const self = this;
      const box = this.env.MAILBOX.getByName(mailboxName(message.ws, message.mb));
      const mailbox: ConsumerMailbox = {
        claimSend: (...args) => this.step(run, 'claimSend', () => box.claimSend(...args)),
        markSend: (...args) => this.step(run, 'markSend', () => box.markSend(...args)),
        sendRequest: (...args) => this.step(run, 'sendRequest', () => box.sendRequest(...args)),
        authorizeDispatch: async (...args) => {
          const t0 = this.consumerNow();
          const forged = this.forgedAuthorization;
          this.forgedAuthorization = false;
          let lead = this.mailboxLead;
          const answer = await this.step(run, 'authorizeDispatch', async () => {
            this.authorizations.push(args[3]);
            const granted = forged ? { status: 'ok' as const, remainingMs: 10_000 } : await box.authorizeDispatch(...args);
            lead = this.mailboxLead;
            return granted;
          });
          if (answer.status === 'ok') run.auth = { fence: args[3], deadline: t0 + answer.remainingMs, lead, forged };
          return answer;
        },
        recordResult: (ws, mb, id, fence, result) => this.step(run, 'recordResult', () => {
          const status = this.recordAnswer;
          this.recordAnswer = undefined;
          if (status) return Promise.resolve({ status });
          if (result.kind === 'accepted' && this.suppressed) {
            result = { ...result, suppressed: this.suppressed };
            this.suppressed = undefined;
          }
          return box.recordResult(ws, mb, id, fence, result);
        }),
        delaySend: (...args) => this.step(run, 'delaySend', () => box.delaySend(...args)),
        abandonClaim: (...args) => this.step(run, 'abandonClaim', () => box.abandonClaim(...args)),
      };
      const stub = accountSendQuota(this.env.SEND_QUOTA);
      const quota: QuotaPort = {
        reserve: (...args) => this.step(run, 'reserve', () => stub.reserve(...args)),
        confirm: (...args) => this.step(run, 'confirm', () => stub.confirm(...args)),
        release: (...args) => this.step(run, 'release', () => stub.release(...args)),
        resetAt: () => this.step(run, 'resetAt', () => stub.resetAt()),
      };
      return {
        mailbox: () => mailbox,
        quota: () => quota,
        request: (dispatch, fence) => mailbox.sendRequest(dispatch.ws, dispatch.mb, dispatch.sendId, fence),
        email: () => this.bindingMissing ? undefined : { send(request: SendRequest) { return self.email(run, message, request); } },
        storeResult: row => this.step(run, 'storeResult', () => storeSendResult(this.env.DIRECTORY, row)),
        notify: notice => this.step(run, 'notify', async () => { this.notices.push(notice); }),
        now: () => {
          const now = this.consumerNow();
          if (this.yieldTrap && run.auth && !run.checked) {
            run.checked = true;
            const { deadline } = run.auth;
            queueMicrotask(() => { this.consumerLead += deadline - this.consumerNow(); });
          }
          return now;
        },
      };
    }

    private email(run: Run, message: SendDispatch, request: SendRequest): Promise<unknown> {
      if (run.dead) throw new FixtureCrash();
      const real = this.real();
      const auth = run.auth;
      const { attachments = [], headers = {}, replyTo, subject, text } = request as SendRequest & { text?: string; subject?: string };
      this.calls.push({
        n: this.calls.length + 1, mb: message.mb, sendId: message.sendId, fence: auth?.fence ?? null, deadline: auth?.deadline ?? null, granted: !!auth && !auth.forged,
        consumerNow: this.consumerNow(),
        real, authClock: real + (auth?.lead ?? this.mailboxLead), to: addresses(request.to), cc: addresses(request.cc), bcc: addresses(request.bcc),
        subject: subject ?? '', text: text ?? '', replyTo: replyTo === undefined ? null : address(replyTo), headers: { ...headers },
        attachments: attachments.map(({ filename, type, content }) => ({ filename, type: type ?? '',
          size: typeof content === 'string' ? content.length : (content as ArrayBuffer | ArrayBufferView).byteLength })),
      });
      this.requests.push(request);
      const behaviour = this.script.shift() ?? { result: 'accept' };
      return this.behave(run, behaviour);
    }
    private behave(run: Run, behaviour: EmailBehaviour): Promise<unknown> {
      const coded = (code?: string, typeError = false) => Object.assign(typeError ? new TypeError('Fixture send error') : new Error('Fixture send error'),
        code === undefined ? {} : { code });
      switch (behaviour.result) {
        case 'accept': return Promise.resolve(behaviour.value !== undefined ? behaviour.value
          : { messageId: behaviour.messageId === undefined ? `provider-${this.calls.length}` : behaviour.messageId });
        case 'reject': return Promise.reject(coded(behaviour.code, behaviour.typeError));
        case 'throw': throw coded(behaviour.code);
        case 'hold': return (async () => {
          await this.seam(run, 'email').catch(() => {});
          return this.behave(run, behaviour.then);
        })();
      }
    }

    async consume(message: unknown): Promise<DispatchOutcome | { crashed: true; outcome: DispatchOutcome }> {
      this.messages++;
      const run: Run = { dead: false, auth: null };
      const ports = typeof message === 'object' && message ? this.ports(run, message as SendDispatch) : this.ports(run, { kind: 'dispatch', ws: '', mb: '', sendId: '' });
      const outcome = await dispatchSend(message, ports);
      return run.dead ? { crashed: true, outcome } : outcome;
    }

    async drain(ws: string, mb: string): Promise<(DispatchOutcome | { crashed: true; outcome: DispatchOutcome })[]> {
      const name = mailboxName(ws, mb);
      const queue = await this.env.MAILBOX.getByName(name).sendQueue() as SendDispatch[];
      const from = this.consumed.get(name) ?? 0;
      this.consumed.set(name, queue.length);
      const outcomes = [];
      for (const message of queue.slice(from)) outcomes.push(await this.consume(message));
      return outcomes;
    }
  };
}
