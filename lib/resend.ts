import { render, toPlainText } from "@react-email/render";
import nodemailer from "nodemailer";
import type { ReactElement } from "react";

import { CEO_SUMMIT_CONTACT } from "@/lib/ceo-summit-contact";

// nodemailer 10 embarque ses propres types et n'exporte plus l'espace de noms
// `nodemailer.Transporter` de @types/nodemailer.
type Transporter = ReturnType<typeof nodemailer.createTransport>;

/**
 * 22 septembre 2026 — remplace l'envoi via l'API Resend par un envoi SMTP
 * direct sur la boîte mail existante de ceo-summit.mg, plutôt que d'ouvrir un
 * nouveau compte chez un prestataire tiers. Le fichier garde son nom
 * (`lib/resend.ts`, 30+ imports ailleurs dans le projet) pour ne pas propager
 * un renommage sans rapport avec ce changement. Le SMTP pur ne remonte
 * aucun évènement d'ouverture : pas de taux d'ouverture des campagnes.
 */
/**
 * Audit MVP (25 septembre 2026) — en production, l'absence de SMTP ne fait
 * plus replier silencieusement sur Maildev (localhost:1025, inexistant sur le
 * serveur : les emails partaient dans le vide sans que personne ne le voie).
 * Seul un `MAIL_DEV_MODE=true` explicite active Maildev en production ; sinon
 * `sendTransactionalEmail` lève une `EmailNotConfiguredError`. En
 * développement, le repli Maildev automatique est conservé.
 */
function isMailDevMode(): boolean {
  if (process.env.MAIL_DEV_MODE === "true") return true;
  if (process.env.NODE_ENV === "production") return false;
  return !isSmtpConfigured();
}

/** Levée en production quand aucun SMTP n'est configuré — l'email n'est pas parti. */
export class EmailNotConfiguredError extends Error {
  constructor(to: string) {
    super(`SMTP non configuré — email non envoyé à ${to}`);
    this.name = "EmailNotConfiguredError";
  }
}

/**
 * Expéditeur par défaut : `EMAIL_FROM`, sinon le compte SMTP lui-même (la
 * plupart des serveurs refusent un expéditeur différent du compte
 * authentifié), sinon l'adresse générique.
 */
export function getDefaultFromAddress(): string {
  return process.env.EMAIL_FROM || process.env.SMTP_USER || "noreply@ceo-summit.mg";
}

/** Whether real (non-placeholder) SMTP credentials are present — used by the
 * admin settings page to show accurate "Connecté"/"Non configuré" status,
 * independent of the MAIL_DEV_MODE override above. */
export function isSmtpConfigured(): boolean {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const password = process.env.SMTP_PASSWORD;
  return Boolean(host && user && password) && host !== "smtp.exemple.mg";
}

let devTransport: Transporter | null = null;

function getDevTransport(): Transporter {
  if (!devTransport) {
    devTransport = nodemailer.createTransport({
      host: process.env.MAILDEV_HOST || "localhost",
      port: Number(process.env.MAILDEV_PORT || 1025),
      secure: false,
      ignoreTLS: true,
    });
  }
  return devTransport;
}

let smtpTransport: Transporter | null = null;

function getSmtpTransport(): Transporter {
  if (!smtpTransport) {
    const port = Number(process.env.SMTP_PORT || 587);
    smtpTransport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      // 465 = TLS implicite dès la connexion ; tout autre port (587, 25)
      // démarre en clair puis passe en TLS via STARTTLS — nodemailer le fait
      // automatiquement quand secure: false et que le serveur l'annonce.
      secure: port === 465,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASSWORD,
      },
    });
  }
  return smtpTransport;
}

/** Pièce jointe : le fichier .ics des rendez-vous B2B confirmés (module 21). */
export interface EmailAttachment {
  filename: string;
  content: string;
  contentType: string;
}

interface SendTransactionalEmailArgs {
  to: string;
  subject: string;
  react: ReactElement;
  attachments?: EmailAttachment[];
}

/**
 * Central send function — every transactional email in the app (activation,
 * password reset, event reminders, Deal Room notifications...) goes through
 * this so we have one place to add retry/logging/bounce handling later.
 */
export async function sendTransactionalEmail({
  to,
  subject,
  react,
  attachments,
}: SendTransactionalEmailArgs) {
  const from = getDefaultFromAddress();

  if (!isMailDevMode() && !isSmtpConfigured()) {
    console.error(`[email] SMTP non configuré — email non envoyé à ${to}`, { subject });
    throw new EmailNotConfiguredError(to);
  }

  const html = await render(react);
  // 14 oct. 2026 (délivrabilité) — un e-mail HTML seul, sans version texte,
  // est un signal de spam classique ; les réponses vont à l'adresse de
  // contact de CEO Summit plutôt qu'à l'expéditeur automatique.
  const text = toPlainText(html);
  const replyTo = CEO_SUMMIT_CONTACT.email;

  if (isMailDevMode()) {
    try {
      await getDevTransport().sendMail({ from, to, replyTo, subject, html, text, attachments });
    } catch (err) {
      console.error(
        "[mail] MAIL_DEV_MODE actif mais Maildev est injoignable sur " +
          `${process.env.MAILDEV_HOST || "localhost"}:${process.env.MAILDEV_PORT || 1025}` +
          " — lance `npx maildev` (UI sur http://localhost:1080).",
        err
      );
      throw err;
    }
    return { id: "maildev-local" };
  }

  try {
    const info = await getSmtpTransport().sendMail({
      from,
      to,
      replyTo,
      subject,
      html,
      text,
      attachments,
    });
    return { id: info.messageId };
  } catch (err) {
    // Caller decides whether to throw/retry; we always log for the audit trail.
    console.error("[mail] failed to send email via SMTP", { to, subject, err });
    throw new Error(`Failed to send email: ${err instanceof Error ? err.message : String(err)}`);
  }
}
