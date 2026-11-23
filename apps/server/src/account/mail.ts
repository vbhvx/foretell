import type pg from "pg";

export interface OutgoingMail {
  to: string;
  subject: string;
  body: string;
  /** The action link in the message (verify, reset), kept apart so dev tools and tests can read it. */
  link?: string;
}
export interface MailOpts {
  appUrl: string;
  devOutbox: boolean;
  pool: pg.Pool;
}

/**
 * Development mailer. No provider is configured, so nothing is ever sent: the message is logged to the console
 * and, in development and test (or with MAIL_DEV_OUTBOX=1), kept in `dev_emails` so GET /v1/dev/outbox and the tests can read it.
 */
export async function sendMail(opts: MailOpts, mail: OutgoingMail): Promise<void> {
  console.info(JSON.stringify({ level: "info", msg: "mail (not sent: no provider configured)", to: mail.to, subject: mail.subject, ...(opts.devOutbox && mail.link ? { link: mail.link } : {}) }));
  if (opts.devOutbox) {
    await opts.pool.query("INSERT INTO dev_emails (to_email, subject, body, link) VALUES ($1,$2,$3,$4)", [mail.to, mail.subject, mail.body, mail.link ?? null]);
  }
}

export const verifyEmailMail = (appUrl: string, to: string, token: string): OutgoingMail => {
  const link = `${appUrl}/app#/verify?token=${token}`;
  return { to, subject: "Confirm your email for Foretell", body: `Confirm your email address to unlock API keys and emailed codes.\n\n${link}\n\nThe link works once and expires in 24 hours. Foretell is a simulation: points have no cash value.`, link };
};
export const resetPasswordMail = (appUrl: string, to: string, token: string): OutgoingMail => {
  const link = `${appUrl}/app#/reset?token=${token}`;
  return { to, subject: "Reset your Foretell password", body: `Use this link to choose a new password. You will be signed out everywhere.\n\n${link}\n\nIf you did not ask for this, ignore this message. The link works once and expires in 1 hour.`, link };
};
export const otpMail = (to: string, code: string): OutgoingMail => ({
  to,
  subject: `Your Foretell code: ${code}`,
  body: `Your sign-in code is ${code}. It expires in 10 minutes. If you did not try to sign in, change your password.`,
});
