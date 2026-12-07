#!/usr/bin/env node
// Prints an argon2id PHC string for PETIT_PASSWORD_HASH. The password is read from stdin
// (or typed without echo on a terminal) so it never lands in shell history.
import { argon2Sync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

async function prompt() {
  if (!process.stdin.isTTY) return readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  const ask = label => new Promise(done => {
    process.stderr.write(label);
    let text = '';
    process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding('utf8');
    const onData = chunk => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {process.stdin.setRawMode(false); process.stdin.pause(); process.stdin.off('data', onData); process.stderr.write('\n'); return done(text);}
        if (ch === '\u0003') process.exit(130);
        text = ch === '\u007f' ? text.slice(0, -1) : text + ch;
      }
    };
    process.stdin.on('data', onData);
  });
  const first = await ask('密码: '), second = await ask('再输一次: ');
  if (first !== second) throw Error('两次输入不一致');
  return first;
}
const password = await prompt();
if (password.length < 12) {console.error('密码至少 12 个字符'); process.exit(1);}
const m = 65536, t = 3, p = 4, salt = randomBytes(16);
const hash = argon2Sync('argon2id', {message: password, nonce: salt, memory: m, passes: t, parallelism: p, tagLength: 32});
const b64 = buf => buf.toString('base64').replace(/=+$/, '');
console.log(`$argon2id$v=19$m=${m},t=${t},p=${p}$${b64(salt)}$${b64(hash)}`);
