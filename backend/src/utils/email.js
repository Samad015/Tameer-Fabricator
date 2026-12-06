const nodemailer = require('nodemailer');

function getEmailConfig(env = process.env) {
  const sender = env.EMAIL_USER?.trim();
  if (!sender) return null;

  const host = env.SMTP_HOST?.trim();
  const user = env.SMTP_USER?.trim();
  const pass = env.SMTP_PASS;
  const port = Number(env.SMTP_PORT?.trim() || 587);
  if (host && user && pass?.trim() && Number.isInteger(port) && port >= 1 && port <= 65535) {
    return { sender, smtp: { host, port, auth: { user, pass } } };
  }

  const apiKey = env.BREVO_API_KEY?.trim();
  return apiKey ? { sender, apiKey } : null;
}

async function sendEmail({ toEmail, toName, subject, htmlContent, textContent }) {
  if (!toEmail) return false;
  const config = getEmailConfig();
  if (!config) {
    console.error('Email delivery requires EMAIL_USER and either complete SMTP credentials or BREVO_API_KEY.');
    return false;
  }

  const from = { name: 'Tameer Fabricators', address: config.sender };
  const to = { name: toName || 'Recipient', address: toEmail };
  try {
    if (config.smtp) {
      const secure = config.smtp.port === 465;
      const transport = nodemailer.createTransport({
        ...config.smtp,
        secure,
        requireTLS: process.env.NODE_ENV === 'production' && !secure,
        dnsTimeout: 10000,
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 10000
      });
      await transport.sendMail({ from, to, subject, text: textContent, html: htmlContent });
    } else {
      const response = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json', 'api-key': config.apiKey },
        body: JSON.stringify({
          sender: { name: from.name, email: from.address },
          to: [{ name: to.name, email: to.address }],
          subject,
          textContent,
          htmlContent
        })
      });
      if (!response.ok) {
        console.error('Brevo email delivery failed with HTTP status %d.', response.status);
        return false;
      }
    }
    return true;
  } catch {
    console.error('%s email delivery failed. Check provider connectivity and credentials.', config.smtp ? 'SMTP' : 'Brevo');
    return false;
  }
}

module.exports = sendEmail;
module.exports.getEmailConfig = getEmailConfig;
