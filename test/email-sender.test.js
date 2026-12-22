import assert from 'node:assert/strict';
import test from 'node:test';
import nodemailer from 'nodemailer';

const sent = [];
const createTransport = nodemailer.createTransport;
nodemailer.createTransport = () => ({ sendMail: async mail => { sent.push(mail); } });
const { sendEmailDirect } = await import('../src/tools/emailSender.js');
nodemailer.createTransport = createTransport;

async function deliver(subject, body, attachments) {
  sent.length = 0;
  await sendEmailDirect('someone@example.invalid', subject, body, attachments);
  assert.equal(sent.length, 1);
  return sent[0];
}

test('an email with ordinary spacing leaves exactly as written', async () => {
  const subject = 'Riepilogo: verbale 3/2026 (bozza) 🎉';
  const body = '<p>Ciao Mario,</p>\n\n<p>il file <b>#12</b> è pronto: a < b, 5 > 3.</p>\n<ul>\n <li>uno</li>\n</ul>\r\n<p>-- GemiX</p>';
  const attachments = [{ filename: 'a.txt', content: Buffer.from('a') }];
  const mail = await deliver(subject, body, attachments);
  assert.equal(mail.to, 'someone@example.invalid');
  assert.equal(mail.subject, subject);
  assert.equal(mail.html, body);
  assert.equal(mail.attachments, attachments);
});

test('an email has its spacing tidied, and keeps its line breaks', async () => {
  const mail = await deliver(
    '  Verbale \t della   riunione ',
    '\n  prima  riga   \n\n\tseconda\t\triga\t\n    terza \r\nquarta  \n'
  );
  assert.equal(mail.subject, 'Verbale della riunione');
  assert.equal(mail.html, 'prima riga\n\n\tseconda riga\n terza \r\nquarta');
});

test('an empty subject and body go out as they are', async () => {
  const mail = await deliver('', undefined);
  assert.equal(mail.subject, '');
  assert.equal(mail.html, undefined);
});
