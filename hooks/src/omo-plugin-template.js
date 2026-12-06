// quotahot:omo-extension
// 只在 OmO 内建账户轮换和重试结束后，尝试一次 QuotaHot 账户切换与续跑。
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

// __QUOTAHOT_RECOVERY_POLICY__
// __QUOTAHOT_OMO_RECOVERY__
// __QUOTAHOT_OMO_RECOVERY_STATUS__

const COMMAND = "__QUOTAHOT_OMO_COMMAND_ARGS__";
const QUOTA_ERROR = /\brate[ _-]?limit(?:_exceeded| exceeded|ed)?\b|\busage[ _-]?limit(?:[ _-]reached| has been reached)?\b|\bquota(?:[ _-](?:exhausted|exceeded)| has been exhausted)\b|\btoo many requests\b|you'?ve (?:hit|reached) your|\binsufficient_quota\b|\bresets? (?:at|in)\b/i;
const recovery = createOmoRecovery();

export default function (pi) {
  let quotaFailure;
  let attempted = false;
  let quotaStatus = false;
  let revision = 0;
  let requestIdentity;
  let recoveryEntry;
  let stopSignal;

  function cancelRecovery() {
    if (recoveryEntry) recovery.cancel(recoveryEntry);
    recoveryEntry = undefined;
    stopSignal?.();
    stopSignal = undefined;
  }

  pi.on('input', (event) => {
    if (event.attribution !== 'user') return;
    attempted = false;
    quotaFailure = undefined;
    quotaStatus = false;
    requestIdentity = undefined;
    revision += 1;
    cancelRecovery();
  });
  for (const name of ['session_abort', 'session_shutdown', 'model_select']) {
    pi.on(name, () => {
      revision += 1;
      cancelRecovery();
      quotaFailure = undefined;
      requestIdentity = undefined;
      quotaStatus = false;
    });
  }

  pi.on('before_provider_request', (event, ctx) => {
    requestIdentity = undefined;
    if ((event.model ?? ctx.model)?.provider !== 'chatgpt-subscription') return;
    const credential = ctx.modelRegistry.authStorage.get('chatgpt-subscription');
    if (credential?.type !== 'oauth' || (credential.accounts && credential.accounts.length !== 1)) return;
    const selected = credential.accounts?.[0] ?? credential;
    if (typeof selected.accountId !== 'string' || !selected.accountId) return;
    requestIdentity = {
      accountId: selected.accountId,
      email: typeof selected.email === 'string' ? selected.email : typeof credential.email === 'string' ? credential.email : '',
      loginId: typeof credential.loginId === 'string' ? credential.loginId : '',
    };
  });

  pi.on('after_provider_response', (event, ctx) => {
    if (ctx.model?.provider === 'chatgpt-subscription' && event.status === 429) quotaStatus = true;
  });

  pi.on('turn_end', (event) => {
    const message = event.message;
    if (recoveryEntry && message?.role === 'assistant'
      && ['stop', 'length', 'aborted'].includes(message.stopReason)) {
      revision += 1;
      cancelRecovery();
    }
    quotaFailure = requestIdentity && message?.role === 'assistant' && message.stopReason === 'error'
      && message.provider === 'chatgpt-subscription' && message.failureSource !== 'local'
      && !message.content?.length
      && message.errorCause?.scope !== 'model'
      && (message.errorCause?.type === 'usage_limit'
        || message.providerDiagnostic?.category === 'quota'
        || message.providerDiagnostic?.category === 'rate_limit'
        || typeof message.errorMessage === 'string' && QUOTA_ERROR.test(message.errorMessage)
        || quotaStatus)
      ? { identity: requestIdentity, error: quotaStatus ? '429' : 'quota exhausted' } : undefined;
  });

  function runCheck(ctx, entry, identity, error, recover, signal, quotaCheckAfter) {
    return new Promise((resolve) => {
      const child = spawn(COMMAND[0], [...COMMAND.slice(1), 'run', 'omo'], {
        env: { ...process.env, OMO_CODING_AGENT_DIR: ctx.agentDir },
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      const cancel = () => child.kill('SIGTERM');
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      let output = '';
      let failure = '';
      const timer = setTimeout(() => { failure = 'timeout'; child.kill('SIGKILL'); }, 120_000);
      child.on('error', () => { failure = 'spawn_error'; clearTimeout(timer); signal?.removeEventListener('abort', cancel); resolve(null); });
      child.stdin.on('error', () => { failure ||= 'stdin_error'; child.kill('SIGTERM'); });
      child.stdout.on('data', (chunk) => {
        output += chunk.toString();
        if (output.length > 65_536) child.kill('SIGTERM');
      });
      child.on('close', (code, exitSignal) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        // A child may have already returned a valid reply when its stdin closes.
        if (failure === 'stdin_error' && code === 0 && output.length && output.length <= 65_536 && !signal?.aborted) {
          try { return resolve(JSON.parse(output)); } catch { /* Keep the stdin failure for diagnostics. */ }
        }
        if (!failure) failure = signal?.aborted ? 'aborted' : output.length > 65_536 ? 'output_limit' : code !== 0 ? 'nonzero_exit' : '';
        if (!failure) {
          try { return resolve(JSON.parse(output)); } catch { failure = 'invalid_json'; }
        }
        recovery.log('check_process_failed', [entry], { recover, reason: failure, code, signal: exitSignal });
        resolve(null);
      });
      child.stdin.end(JSON.stringify({ source: 'omo', provider: 'chatgpt-subscription',
        error: { message: error, ...(error === '429' ? { statusCode: 429 } : {}) },
        omoRequest: identity, ...(recover ? { recover: true } : {}),
        ...(Number.isFinite(quotaCheckAfter) ? { quotaCheckAfter } : {}) }));
    });
  }

  async function recoverQuota(ctx, boundary) {
    const signal = ctx.signal;
    if (attempted || !quotaFailure || ctx.model?.provider !== 'chatgpt-subscription' || signal?.aborted) return;
    attempted = true;
    const started = revision;
    const { identity, error } = quotaFailure;
    quotaFailure = undefined;
    const entry = {
      key: JSON.stringify([ctx.agentDir, identity]),
      identity,
      sessionID: ctx.sessionManager?.getSessionId?.() ?? randomUUID(),
      active: () => revision === started && !signal?.aborted && ctx.model?.provider === 'chatgpt-subscription',
      idle: () => ctx.isIdle(),
      run: (options, signal) => runCheck(ctx, entry, identity, error, options.recover, signal, options.quotaCheckAfter),
      notify: (message, kind) => { if (ctx.hasUI) ctx.ui.notify(message, kind); },
      resume: async () => {
        if (!entry.active() || !ctx.isIdle()) return false;
        if (ctx.modelRegistry.authStorage.reload() !== 'loaded') {
          recovery.log('resume_deferred', [entry], { reason: 'auth_reload' });
          return false;
        }
        if (!await pi.setSessionModel(ctx.model) || !entry.active() || !ctx.isIdle()) {
          recovery.log('resume_deferred', [entry], { reason: 'model_or_session_changed' });
          return false;
        }
        cancelRecovery();
        if (ctx.hasUI) ctx.ui.notify('继续当前任务', 'info');
        try { await pi.sendUserMessage('继续当前任务'); }
        catch (error) { recovery.log('resume_failed', [entry], { reason: 'send_message' }); throw error; }
        recovery.log('resume_requested', [entry], { mode: 'background' });
        return true;
      },
    };
    recoveryEntry = entry;
    const abort = () => recovery.cancel(entry);
    signal?.addEventListener('abort', abort, { once: true });
    stopSignal = () => signal?.removeEventListener('abort', abort);
    recovery.log('check_started', [entry], { trigger: boundary ? 'agent_before_settle' : 'agent_settled' });
    const result = await recovery.check(entry, { inline: Boolean(boundary) });
    if (!entry.active()) return;
    if (!result?.switched && !result?.resume) {
      if (ctx.hasUI) ctx.ui.notify('已启动后台额度恢复检查', 'info');
      return;
    }
    if (!boundary) return;
    cancelRecovery();
    if (ctx.modelRegistry.authStorage.reload() !== 'loaded') {
      recovery.log('resume_failed', [entry], { reason: 'auth_reload' });
      return;
    }
    // 同一模型的会话级重设会清除 OmO 为旧账户保留的 provider 额度冷却。
    if (!await pi.setSessionModel(ctx.model) || !entry.active()) {
      recovery.log('resume_failed', [entry], { reason: 'model_or_session_changed' });
      return;
    }
    recovery.log('resume_requested', [entry], { mode: 'inline' });
    if (ctx.hasUI) ctx.ui.notify('继续当前任务', 'info');
    return {
      entries: [...boundary.entries, {
        type: 'custom_message', customType: 'quotahot-recovery', display: false,
        content: '继续当前任务',
      }],
      continue: true,
    };
  }

  pi.on('agent_before_settle', (event, ctx) => {
    if (event.outcome === 'error') return recoverQuota(ctx, event);
  });
  // OmO skips the actionable boundary when quota holds block queued input.
  pi.on('agent_settled', (_event, ctx) => recoverQuota(ctx));
}
