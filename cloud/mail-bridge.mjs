import net from 'node:net';
import tls from 'node:tls';

function sendSmtpCommand(socket, cmd, expectedPrefix, { timeoutMs = 15000, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('smtp_aborted'));
      return;
    }
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`SMTP timeout waiting for "${cmd || 'connect'}"`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const onAbort = () => {
      cleanup();
      reject(signal.reason || new Error('smtp_aborted'));
    };
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      const complete = lines.filter(Boolean).some((l) => /^\d{3} /.test(l));
      if (complete) {
        cleanup();
        if (expectedPrefix && !buffer.trim().startsWith(expectedPrefix)) {
          reject(new Error(`SMTP unexpected response for "${cmd || 'connect'}": ${buffer.trim()}`));
        } else {
          resolve(buffer.trim());
        }
      }
    };
    const onError = (err) => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); reject(new Error('SMTP connection closed unexpectedly')); };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      socket.off('end', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
    socket.on('end', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (cmd !== null) {
      socket.write(cmd + '\r\n');
    }
  });
}

async function sendDirectSmtp({ host, port, user, pass, mail, signal = null, timeoutMs = 15000 }) {
  const implicitTls = port === 465;
  // Force IPv4 to bypass Node's 250ms autoSelectFamily timeout when RTT > 250ms and avoid unreachable IPv6
  let socket = implicitTls
    ? tls.connect({ host, port, servername: host, rejectUnauthorized: true, family: 4 })
    : net.connect({ host, port, family: 4 });

  try {
    await sendSmtpCommand(socket, null, '220', { timeoutMs, signal });
    const ehloRes = await sendSmtpCommand(socket, 'EHLO nera-cloud.local', '250', { timeoutMs, signal });

    if (!implicitTls) {
      if (!/STARTTLS/i.test(ehloRes)) {
        throw new Error('SMTP server does not advertise STARTTLS; refusing plaintext credentials');
      }
      await sendSmtpCommand(socket, 'STARTTLS', '220', { timeoutMs, signal });
      socket = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          tlsSock.destroy();
          reject(new Error('SMTP STARTTLS handshake timeout'));
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        const tlsSock = tls.connect({
          socket,
          servername: host,
          rejectUnauthorized: true
        }, () => {
          clearTimeout(timer);
          resolve(tlsSock);
        });
        tlsSock.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      await sendSmtpCommand(socket, 'EHLO nera-cloud.local', '250', { timeoutMs, signal });
    }

    if (user && pass) {
      await sendSmtpCommand(socket, 'AUTH LOGIN', '334', { timeoutMs, signal });
      await sendSmtpCommand(socket, Buffer.from(user).toString('base64'), '334', { timeoutMs, signal });
      await sendSmtpCommand(socket, Buffer.from(pass).toString('base64'), '235', { timeoutMs, signal });
    }
    await sendSmtpCommand(socket, `MAIL FROM:<${mail.envelopeFrom || mail.from}>`, '250', { timeoutMs, signal });
    await sendSmtpCommand(socket, `RCPT TO:<${mail.to}>`, '250', { timeoutMs, signal });
    await sendSmtpCommand(socket, 'DATA', '354', { timeoutMs, signal });
    const encodedSubject = /[^\x20-\x7E]/.test(mail.subject)
      ? `=?UTF-8?B?${Buffer.from(mail.subject, 'utf8').toString('base64')}?=`
      : mail.subject;
    const rawMsg = [
      `From: ${mail.from}`,
      `To: ${mail.to}`,
      `Subject: ${encodedSubject}`,
      `X-Nera-Thread-Id: ${mail.headers['X-Nera-Thread-Id']}`,
      `X-Nera-Task-Id: ${mail.headers['X-Nera-Task-Id']}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      String(mail.text || '').replace(/\r\n|\r|\n/g, '\r\n').replace(/^\./gm, '..'),
      '.'
    ].join('\r\n');
    await sendSmtpCommand(socket, rawMsg, '250', { timeoutMs, signal });
    await sendSmtpCommand(socket, 'QUIT', '221', { timeoutMs: 3000, signal }).catch(() => {});
  } finally {
    socket.destroy();
  }
}

/**
 * Email / IMAP / SMTP bridge for Nera mailbox channel ('gmail_imap').
 */
export function createMailBridge(options = {}) {
  const smtpHost = options.smtpHost ?? process.env.NERA_SMTP_HOST ?? process.env.SMTP_HOST ?? '';
  const smtpPort = Number(options.smtpPort ?? process.env.NERA_SMTP_PORT ?? process.env.SMTP_PORT ?? 587);
  const smtpUser = options.smtpUser ?? process.env.NERA_SMTP_USER ?? process.env.SMTP_USER ?? '';
  const smtpPass = options.smtpPass ?? process.env.NERA_SMTP_PASS ?? process.env.SMTP_PASS ?? '';
  const fromAddr = options.fromAddr ?? process.env.NERA_MAIL_FROM ?? smtpUser ?? 'nera@localhost';
  const fromHeader = options.fromHeader ?? fromAddr;
  const relayUrl = options.relayUrl ?? process.env.NERA_SMTP_RELAY_URL ?? '';
  const imapFetcher = options.imapFetcher ?? null;
  const transport = options.transport ?? null;
  const sentLog = [];
  const seenMessageIds = new Set();

  async function sendReply({ to, subject, content, threadId, taskId, preserveSubject = false, signal = null }) {
    const finalSubject = preserveSubject
      ? (subject || 'Nera Notification')
      : (subject ? (subject.startsWith('Re:') ? subject : `Re: ${subject}`) : 'Re: Nera Task Update');
    const mail = {
      envelopeFrom: fromAddr,
      from: fromHeader,
      to,
      subject: finalSubject,
      text: content,
      headers: {
        'X-Nera-Thread-Id': threadId || '',
        'X-Nera-Task-Id': taskId || ''
      },
      sentAt: Date.now()
    };

    if (typeof transport === 'function') {
      await transport(mail, signal);
      sentLog.push({ ...mail, mode: 'custom' });
      return { delivered: true, mode: 'custom', mail };
    }

    if (relayUrl) {
      const res = await fetch(relayUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...mail, smtp: { host: smtpHost, port: smtpPort, user: smtpUser, pass: smtpPass } }),
        signal: signal || AbortSignal.timeout(15000)
      });
      if (!res.ok) {
        throw new Error(`SMTP relay failed with status ${res.status}`);
      }
      sentLog.push({ ...mail, mode: 'relay' });
      return { delivered: true, mode: 'relay', mail };
    }

    if (smtpHost) {
      await sendDirectSmtp({ host: smtpHost, port: smtpPort, user: smtpUser, pass: smtpPass, mail, signal });
      sentLog.push({ ...mail, mode: 'smtp' });
      return { delivered: true, mode: 'smtp', mail };
    }

    throw new Error('SMTP not configured: set NERA_SMTP_HOST or NERA_SMTP_RELAY_URL');
  }

  async function ingestImapMessages(messages, onInbound) {
    const results = [];
    for (const item of messages || []) {
      const msgId = item.message_id || item.messageId;
      if (msgId && seenMessageIds.has(msgId)) continue;
      if (msgId) seenMessageIds.add(msgId);
      results.push(await onInbound({
        message_id: msgId || null,
        thread_id: item.thread_id,
        channel: 'gmail_imap',
        sender: item.from,
        subject: item.subject,
        content: item.text || item.content || ''
      }));
    }
    return results;
  }

  async function pollImapOnce(onInbound) {
    if (typeof imapFetcher !== 'function') return [];
    const msgs = await imapFetcher();
    return ingestImapMessages(msgs, onInbound);
  }

  return {
    sendReply,
    ingestImapMessages,
    pollImapOnce,
    getSentLog: () => [...sentLog]
  };
}
