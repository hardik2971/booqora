// The one email layout every Booqora email uses: a centred logo, a white card with a brand-colour
// accent, a heading, the message, an optional button (with the plain link underneath for mail
// apps that block buttons), and a quiet footer. Table-based and inline-styled so it renders the
// same in Gmail, Outlook, Apple Mail and on phones.

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Plain text (with blank lines between paragraphs) to safe HTML paragraphs. */
export function paragraphs(text) {
  return String(text ?? '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p style="margin:0 0 16px;font-size:15px;line-height:1.65;color:#3d3352">${esc(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

const safeColor = (c) => (/^#[0-9a-f]{3,8}$/i.test(String(c || '')) ? c : '#6431DD');
// https only (plain http just for local emulator links).
const safeUrl = (u) => (/^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)[:/])[^\s"'<>]+$/i.test(String(u || '')) ? String(u) : '');

/**
 * @param {object} o
 * @param {string} o.brandName   shown under the logo and in the footer
 * @param {string} [o.brandColor] accent and button colour (#hex)
 * @param {string} [o.logoUrl]   https image; the brand name is shown in text when missing
 * @param {number} [o.logoHeight]
 * @param {string} [o.preheader] the grey preview line in the inbox list
 * @param {string} [o.eyebrow]   small label above the heading
 * @param {string} o.heading
 * @param {string} o.bodyHtml    already-escaped HTML (use paragraphs())
 * @param {{label:string,url:string}} [o.button]
 * @param {string} [o.noteHtml]  small text under the button (already escaped)
 * @param {string} [o.footerHtml] (already escaped)
 */
export function layout(o) {
  const color = safeColor(o.brandColor);
  const name = esc(o.brandName || 'Booqora');
  const logo = safeUrl(o.logoUrl);
  const btnUrl = o.button ? safeUrl(o.button.url) : '';
  const logoBlock = logo
    ? `<img src="${esc(logo)}" alt="${name}" height="${Number(o.logoHeight) || 40}" style="display:block;margin:0 auto;border:0;outline:none;height:${Number(o.logoHeight) || 40}px;width:auto;max-width:240px">`
    : `<div style="font-size:22px;font-weight:800;letter-spacing:-0.3px;color:#1c0938">${name}</div>`;
  const button = btnUrl
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px"><tr>
         <td align="center" bgcolor="${color}" style="border-radius:10px;background:${color}">
           <a href="${esc(btnUrl)}" target="_blank" style="display:inline-block;padding:14px 30px;font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:10px;font-family:'Segoe UI',Helvetica,Arial,sans-serif">${esc(o.button.label)}</a>
         </td></tr></table>
       <p style="margin:0 0 6px;font-size:12.5px;color:#7a7090">Button not working? Copy this link into your browser:</p>
       <p style="margin:0 0 20px;font-size:12.5px;line-height:1.5;word-break:break-all"><a href="${esc(btnUrl)}" target="_blank" style="color:${color};text-decoration:underline">${esc(btnUrl)}</a></p>`
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">
<title>${esc(o.heading)}</title></head>
<body style="margin:0;padding:0;background:#f4f1fb;-webkit-text-size-adjust:100%;font-family:'Segoe UI',Helvetica,Arial,sans-serif;color:#1c0938">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${esc(o.preheader || '')}&#8203;&#847;&#8203;&#847;&#8203;&#847;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f1fb">
<tr><td align="center" style="padding:36px 14px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:580px">
    <tr><td align="center" style="padding:0 0 22px">${logoBlock}</td></tr>
    <tr><td style="background:#ffffff;border-radius:18px;border:1px solid #e7e1f3;overflow:hidden;box-shadow:0 8px 28px rgba(60,20,120,0.08)">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr><td style="height:6px;line-height:6px;font-size:0;background:${color}${color.toLowerCase() === '#6431dd' ? ';background-image:linear-gradient(90deg,#6431dd,#9b6bff)' : ''}">&nbsp;</td></tr>
        <tr><td style="padding:36px 40px 14px">
          ${o.eyebrow ? `<p style="margin:0 0 10px;font-size:12px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:${color}">${esc(o.eyebrow)}</p>` : ''}
          <h1 style="margin:0 0 18px;font-size:24px;line-height:1.3;font-weight:800;color:#1c0938">${esc(o.heading)}</h1>
          ${o.bodyHtml || ''}
          ${button}
          ${o.noteHtml ? `<div style="margin:4px 0 22px;padding:14px 16px;background:#f8f6fd;border-radius:10px;font-size:13px;line-height:1.55;color:#5d5373">${o.noteHtml}</div>` : ''}
        </td></tr>
      </table>
    </td></tr>
    <tr><td align="center" style="padding:24px 20px 0;font-size:12px;line-height:1.6;color:#8b82a0">${o.footerHtml || `Sent by ${name}`}</td></tr>
  </table>
</td></tr></table>
</body></html>`;
}

/** Booqora account emails: "verify" (confirm the address) and "reset" (choose a new password). */
export function accountEmail(kind, { appUrl, email, firstName, link }) {
  const year = new Date().getFullYear();
  const hi = firstName ? `Hi ${firstName},` : 'Hi,';
  const common = {
    brandName: 'Booqora',
    brandColor: '#6431DD',
    logoUrl: `${appUrl}/email/booqora-logo.png`,
    logoHeight: 40,
    button: { url: link },
    footerHtml: `Booqora · Rental management for growing businesses<br>You received this email because of a request on your Booqora account (${esc(email)}).<br>© ${year} Booqora`,
  };
  if (kind === 'verify') {
    return {
      subject: 'Confirm your email address for Booqora',
      text: `${hi}\n\nConfirm your email address for Booqora with this link:\n${link}\n\nIf you did not create a Booqora account, you can ignore this email.\n\nThe Booqora team`,
      html: layout({
        ...common,
        preheader: 'One click to confirm your email and secure your Booqora account.',
        eyebrow: 'Confirm your email',
        heading: 'Welcome to Booqora',
        bodyHtml: paragraphs(`${hi}\n\nPlease confirm that ${email} is your email address. It keeps your account secure, and makes sure invoices, booking updates and password resets reach you.`),
        button: { label: 'Confirm email address', url: link },
        noteHtml: "<strong>Didn't create a Booqora account?</strong> You can safely ignore this email. Nothing happens until the button is used. If the link has expired, send a new one from <em>My profile</em> in Booqora.",
      }),
    };
  }
  return {
    subject: 'Reset your Booqora password',
    text: `${hi}\n\nReset the password for your Booqora account (${email}) with this link:\n${link}\n\nThe link works once and expires in 1 hour. If you did not ask for this, ignore this email; your password stays the same.\n\nThe Booqora team`,
    html: layout({
      ...common,
      preheader: 'Use this link to choose a new password. It expires in 1 hour.',
      eyebrow: 'Password reset',
      heading: 'Reset your password',
      bodyHtml: paragraphs(`${hi}\n\nWe received a request to reset the password for your Booqora account, ${email}. Choose a new password with the button below.`),
      button: { label: 'Choose a new password', url: link },
      noteHtml: "<strong>For your security:</strong> the link works once and expires in 1 hour. Didn't ask for this? Ignore this email. Your password stays the same, and nobody can change it without this link.",
    }),
  };
}
