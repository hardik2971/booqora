// A tiny SMTP server for the emulator tests: accepts every message and keeps it in memory, so
// tests can read exactly what the Cloud Functions sent. Never use outside tests.
import net from 'node:net';

export function createFakeSmtp({ port = 4951 } = {}) {
  const messages = [];
  const state = { failAuth: false }; // true: refuse the login, like a revoked Gmail app password
  const server = net.createServer((sock) => {
    let data = false;
    let buf = '';
    let msg = { from: '', to: [], raw: '' };
    const say = (line) => sock.write(`${line}\r\n`);
    say('220 fake-smtp ready');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (;;) {
        if (data) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          msg.raw = buf.slice(0, end).replace(/\r\n\.\./g, '\r\n.');
          buf = buf.slice(end + 5);
          data = false;
          messages.push(msg);
          msg = { from: '', to: [], raw: '' };
          say('250 OK queued');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO') { sock.write('250-fake-smtp\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n'); }
        else if (cmd === 'HELO') say('250 fake-smtp');
        else if (cmd === 'AUTH') say(state.failAuth ? '535 5.7.8 Username and Password not accepted' : '235 Authentication successful');
        else if (cmd === 'MAIL') { msg.from = line; say('250 OK'); }
        else if (cmd === 'RCPT') { msg.to.push(line.replace(/^RCPT TO:\s*/i, '').replace(/[<>]/g, '')); say('250 OK'); }
        else if (cmd === 'DATA') { data = true; say('354 End data with <CR><LF>.<CR><LF>'); }
        else if (cmd === 'QUIT') { say('221 Bye'); sock.end(); }
        else say('250 OK');
      }
    });
    sock.on('error', () => {});
  });
  return {
    messages,
    state,
    /** Decoded text of a message (quoted-printable soft breaks undone). */
    text: (m) => m.raw.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))),
    start: () => new Promise((r) => server.listen(port, '127.0.0.1', r)),
    stop: () => new Promise((r) => server.close(() => r())),
  };
}
