const assert = require('node:assert/strict');
const { test } = require('node:test');
const nodemailer = require('nodemailer');
const sendEmail = require('../src/utils/email');

const message = { toEmail: 'dealer@example.test', toName: 'Dealer', subject: 'Verification' };

test('incomplete SMTP uses Brevo for HTML and text, while complete SMTP takes precedence', async t => {
  const variables = {
    NODE_ENV: 'production', EMAIL_USER: 'sender@example.test', BREVO_API_KEY: 'test-key',
    SMTP_HOST: 'smtp.example.test', SMTP_PORT: '587', SMTP_USER: '', SMTP_PASS: ''
  };
  const previous = Object.fromEntries(Object.keys(variables).map(name => [name, process.env[name]]));
  Object.assign(process.env, variables);
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const api = t.mock.method(global, 'fetch', async () => Response.json({ messageId: 'test' }));
  const sendMail = t.mock.fn(async () => {});
  const smtp = t.mock.method(nodemailer, 'createTransport', () => ({ sendMail }));

  assert.equal(await sendEmail({ ...message, htmlContent: '<p>Verification</p>' }), true);
  assert.equal(await sendEmail({ ...message, textContent: 'Reset your password' }), true);
  assert.equal(smtp.mock.callCount(), 0);
  assert.equal(api.mock.callCount(), 2);
  assert.equal(JSON.parse(api.mock.calls[0].arguments[1].body).htmlContent, '<p>Verification</p>');
  assert.equal(JSON.parse(api.mock.calls[1].arguments[1].body).textContent, 'Reset your password');

  Object.assign(process.env, { SMTP_USER: 'smtp-user', SMTP_PASS: 'smtp-password' });
  assert.equal(await sendEmail({ ...message, textContent: 'SMTP text' }), true);
  assert.equal(api.mock.callCount(), 2);
  assert.equal(smtp.mock.calls[0].arguments[0].requireTLS, true);
  assert.equal(sendMail.mock.calls[0].arguments[0].text, 'SMTP text');
});

test('incomplete mail settings are rejected for production startup validation', () => {
  assert.equal(sendEmail.getEmailConfig({ EMAIL_USER: 'sender@example.test', SMTP_HOST: 'smtp.example.test' }), null);
  assert.equal(sendEmail.getEmailConfig({ BREVO_API_KEY: 'test-key' }), null);
});
